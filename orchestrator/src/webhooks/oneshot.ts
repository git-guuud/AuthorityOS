/**
 * 1Shot webhook receiver.
 *
 * 1Shot relays our authority transactions and POSTs a *signed* status update to
 * a `destinationUrl` we register per transaction. This module verifies that
 * signature, correlates the update to the {@link Transaction} we recorded at
 * submit time (via `relayerRef`), and emits a `transaction.updated` event so the
 * live authority graph reflects real on-chain confirmation instead of polling.
 *
 * ── Signature scheme (per 1Shot docs) ──────────────────────────────────────
 * Webhooks are **Ed25519-signed**, NOT HMAC. The signature is a base64 string
 * carried *inside* the JSON body under `signature`; you verify it against the
 * **base64 Ed25519 public key** shown on the contract method's details page in
 * the 1Shot dashboard (config: `ONESHOT_WEBHOOK_PUBLIC_KEY`). There is no shared
 * secret.
 *
 * Because the signature lives in the body, the signed bytes must be the body
 * with `signature` removed. 1Shot's exact canonical serialization isn't
 * published (their client SDK ships a helper); we reconstruct it as
 * `JSON.stringify(payload-without-signature)`. This is the documented best
 * effort — when we add `@1shotapi/client-sdk` for the real DelegationPort
 * (Day 3), swap {@link verifyOneShotSignature}'s body for the SDK's verifier and
 * delete this note. See RESOURCES.md.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type { Request, Response } from "express";
import type { TxHash, TxStatus, Transaction } from "@authorityos/shared";
import type { Store } from "../store.js";
import type { EventSink } from "../ports/index.js";

// ─── Payload shape (subset we use) ────────────────────────────────────────────

/** The transaction-status webhook 1Shot POSTs to our `destinationUrl`. */
export interface OneShotWebhookEvent {
  /** e.g. "TransactionExecutionSuccess" / "...Failure" / "...Submitted". */
  eventName: string;
  data: {
    /** 1Shot's id for this execution — what we store as `relayerRef`. */
    transactionExecutionId?: string;
    transactionId?: string;
    chain?: number;
    transactionReceipt?: {
      transactionHash?: string;
      [k: string]: unknown;
    };
    [k: string]: unknown;
  };
  timestamp: number;
  apiVersion: number;
  /** base64 Ed25519 signature over the body sans this field. */
  signature: string;
}

// ─── Signature verification ───────────────────────────────────────────────────

/** Build a Node KeyObject from a base64 Ed25519 public key (raw 32B or SPKI). */
function ed25519KeyFromBase64(b64: string): KeyObject {
  const bytes = Buffer.from(b64, "base64");
  // Raw 32-byte keys need the fixed SPKI DER prefix; longer inputs are assumed
  // to already be SPKI/DER.
  const der =
    bytes.length === 32
      ? Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), bytes])
      : bytes;
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

/**
 * Verify a 1Shot webhook's Ed25519 signature against the configured public key.
 * Returns false (never throws) on any malformed input or key error.
 */
export function verifyOneShotSignature(
  payload: object,
  publicKeyB64: string,
): boolean {
  const { signature, ...signed } = payload as { signature?: unknown };
  if (typeof signature !== "string") return false;
  try {
    const message = Buffer.from(JSON.stringify(signed));
    return verify(null, message, ed25519KeyFromBase64(publicKeyB64), Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

// ─── Event → transaction mapping ──────────────────────────────────────────────

/**
 * Map a 1Shot `eventName` to our {@link TxStatus}. Per 1Shot, Pending/Submitted
 * are non-terminal; Confirmed/Success terminal-ok; Rejected/Reverted/Failure
 * terminal-fail.
 */
export function mapEventNameToTxStatus(eventName: string): TxStatus {
  const n = eventName.toLowerCase();
  if (/(success|confirm)/.test(n)) return "confirmed";
  if (/(fail|revert|reject|error)/.test(n)) return "failed";
  if (/submit/.test(n)) return "submitted";
  return "queued";
}

const EXPLORER_TX_BASE: Record<number, string> = {
  84532: "https://sepolia.basescan.org/tx/", // Base Sepolia
};

function explorerTxUrl(hash: string, chainId?: number): string | null {
  const base = (chainId && EXPLORER_TX_BASE[chainId]) ?? EXPLORER_TX_BASE[84532];
  return base ? `${base}${hash}` : null;
}

// ─── HTTP handler ─────────────────────────────────────────────────────────────

export interface OneShotWebhookDeps {
  store: Store;
  events: EventSink;
  /**
   * base64 Ed25519 public key from the 1Shot method details page. If unset,
   * signatures are NOT verified — dev-only, so the dashboard's validation ping
   * and local ngrok testing work before the key is wired. Set it in prod.
   */
  publicKeyB64?: string;
}

/**
 * Correlate a verified event to a recorded transaction and emit the update.
 * No-op (by design) until a real relay sets `relayerRef` — with the mock
 * adapters every tx has `relayerRef: null`, so nothing matches yet.
 */
function applyEvent(event: OneShotWebhookEvent, deps: OneShotWebhookDeps): void {
  const ref = event.data.transactionExecutionId ?? event.data.transactionId;
  if (!ref) return;
  const found = deps.store.findTransactionByRelayerRef(ref);
  if (!found) return;

  const status = mapEventNameToTxStatus(event.eventName);
  const hash = (event.data.transactionReceipt?.transactionHash as TxHash | undefined) ?? found.tx.hash;
  const explorerUrl = hash ? explorerTxUrl(hash, event.data.chain) : found.tx.explorerUrl;

  const updated = deps.store.updateTransaction(found.missionId, found.tx.id, {
    status,
    hash,
    explorerUrl,
    // A confirmation from the relayer is, by definition, no longer mocked.
    mocked: false,
  });
  if (!updated) return;

  deps.events.publish({
    type: "transaction.updated",
    missionId: found.missionId,
    at: new Date().toISOString(),
    payload: updated,
  });
}

/** Express handler factory for `POST /webhooks/1shot`. */
export function oneShotWebhookHandler(deps: OneShotWebhookDeps) {
  return (req: Request, res: Response) => {
    const payload = req.body as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object" || typeof payload.eventName !== "string") {
      return res.status(400).json({ error: "malformed webhook payload" });
    }

    if (deps.publicKeyB64) {
      if (!verifyOneShotSignature(payload, deps.publicKeyB64)) {
        return res.status(401).json({ error: "invalid signature" });
      }
    } else {
      console.warn(
        "[1shot] ONESHOT_WEBHOOK_PUBLIC_KEY not set — skipping signature verification (dev only)",
      );
    }

    try {
      applyEvent(payload as unknown as OneShotWebhookEvent, deps);
    } catch (err) {
      // Ack regardless: a processing error must not make 1Shot retry-storm us.
      console.error("[1shot] webhook processing error:", err);
    }
    return res.status(200).json({ ok: true });
  };
}

export type { Transaction };
