import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { AuthorityEvent, Mission, Transaction } from "@authorityos/shared";
import { Store } from "../store.js";
import { EventBus } from "../eventBus.js";
import {
  mapEventNameToTxStatus,
  oneShotWebhookHandler,
  verifyOneShotSignature,
  type OneShotWebhookEvent,
} from "./oneshot.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Ed25519 keypair, exposing the public key the way 1Shot publishes it (base64). */
function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyB64 = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  return { privateKey, publicKeyB64 };
}

/** Sign a payload the way the receiver expects: Ed25519 over body-sans-signature. */
function signed(
  body: Omit<OneShotWebhookEvent, "signature">,
  privateKey: ReturnType<typeof keypair>["privateKey"],
): OneShotWebhookEvent {
  const signature = sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString("base64");
  return { ...body, signature };
}

function baseEvent(over: Partial<OneShotWebhookEvent["data"]> = {}): Omit<OneShotWebhookEvent, "signature"> {
  return {
    eventName: "TransactionExecutionSuccess",
    data: { transactionExecutionId: "1shot-exec-1", chain: 84532, ...over },
    timestamp: 1_780_000_000,
    apiVersion: 1,
  };
}

function fakeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function mission(): Mission {
  return {
    id: "mission_1",
    goal: "g",
    budget: "50000000",
    status: "executing",
    rootAccount: "0x1111111111111111111111111111111111111111",
    createdAt: "2026-06-08T00:00:00.000Z",
    updatedAt: "2026-06-08T00:00:00.000Z",
  };
}

function seedTx(store: Store, relayerRef: string): Transaction {
  const m = mission();
  const state = store.create(m);
  const tx: Transaction = {
    id: "tx_1",
    missionId: m.id,
    kind: "delegation",
    status: "submitted",
    hash: null,
    relayerRef,
    explorerUrl: null,
    mocked: false,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
  state.transactions.set(tx.id, tx);
  return tx;
}

// ─── Signature verification ───────────────────────────────────────────────────

describe("verifyOneShotSignature", () => {
  it("accepts a correctly Ed25519-signed payload", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const event = signed(baseEvent(), privateKey);
    expect(verifyOneShotSignature(event, publicKeyB64)).toBe(true);
  });

  it("rejects a tampered payload", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const event = signed(baseEvent(), privateKey);
    const tampered = { ...event, eventName: "TransactionExecutionFailure" };
    expect(verifyOneShotSignature(tampered, publicKeyB64)).toBe(false);
  });

  it("rejects when verified against the wrong public key", () => {
    const { privateKey } = keypair();
    const other = keypair();
    const event = signed(baseEvent(), privateKey);
    expect(verifyOneShotSignature(event, other.publicKeyB64)).toBe(false);
  });

  it("returns false (no throw) on a missing or malformed signature", () => {
    const { publicKeyB64 } = keypair();
    expect(verifyOneShotSignature({ eventName: "x" }, publicKeyB64)).toBe(false);
    expect(verifyOneShotSignature({ signature: 123 }, publicKeyB64)).toBe(false);
  });
});

// ─── eventName → status mapping ───────────────────────────────────────────────

describe("mapEventNameToTxStatus", () => {
  it("maps terminal-ok, terminal-fail, and in-flight events", () => {
    expect(mapEventNameToTxStatus("TransactionExecutionSuccess")).toBe("confirmed");
    expect(mapEventNameToTxStatus("TransactionExecutionFailure")).toBe("failed");
    expect(mapEventNameToTxStatus("TransactionReverted")).toBe("failed");
    expect(mapEventNameToTxStatus("TransactionExecutionSubmitted")).toBe("submitted");
    expect(mapEventNameToTxStatus("SomethingElse")).toBe("queued");
  });
});

// ─── HTTP handler ─────────────────────────────────────────────────────────────

describe("oneShotWebhookHandler", () => {
  it("400s a malformed payload", () => {
    const handler = oneShotWebhookHandler({ store: new Store(), events: new EventBus() });
    const res = fakeRes();
    handler({ body: { nope: true } } as never, res as never);
    expect(res.statusCode).toBe(400);
  });

  it("401s an invalid signature when a public key is configured", () => {
    const { publicKeyB64 } = keypair();
    const handler = oneShotWebhookHandler({
      store: new Store(),
      events: new EventBus(),
      publicKeyB64,
    });
    const res = fakeRes();
    // Signed with a different key → invalid.
    const event = signed(baseEvent(), keypair().privateKey);
    handler({ body: event } as never, res as never);
    expect(res.statusCode).toBe(401);
  });

  it("verifies, correlates by relayerRef, and emits transaction.updated", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const store = new Store();
    const events = new EventBus();
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    seedTx(store, "1shot-exec-1");

    const handler = oneShotWebhookHandler({ store, events, publicKeyB64 });
    const res = fakeRes();
    const event = signed(
      baseEvent({
        transactionExecutionId: "1shot-exec-1",
        transactionReceipt: { transactionHash: "0xdeadbeef" },
      }),
      privateKey,
    );
    handler({ body: event } as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(log).toHaveLength(1);
    const emitted = log[0]!;
    expect(emitted.type).toBe("transaction.updated");
    if (emitted.type === "transaction.updated") {
      expect(emitted.payload.status).toBe("confirmed");
      expect(emitted.payload.hash).toBe("0xdeadbeef");
      expect(emitted.payload.explorerUrl).toBe("https://sepolia.basescan.org/tx/0xdeadbeef");
      // A relayer confirmation is no longer a mock.
      expect(emitted.payload.mocked).toBe(false);
    }
  });

  it("is idempotent: a redelivered confirmation emits only once", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const store = new Store();
    const events = new EventBus();
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    seedTx(store, "1shot-exec-1");

    const handler = oneShotWebhookHandler({ store, events, publicKeyB64 });
    const event = signed(
      baseEvent({
        transactionExecutionId: "1shot-exec-1",
        transactionReceipt: { transactionHash: "0xdeadbeef" },
      }),
      privateKey,
    );

    // 1Shot delivers at-least-once: the same confirmation lands twice.
    const res1 = fakeRes();
    handler({ body: event } as never, res1 as never);
    const res2 = fakeRes();
    handler({ body: event } as never, res2 as never);

    // Both acked 200, but the tx transitioned only once → one emit.
    expect(res1.statusCode).toBe(200);
    expect(res2.statusCode).toBe(200);
    expect(log).toHaveLength(1);
  });

  it("does not regress a confirmed tx when a stale 'submitted' arrives later", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const store = new Store();
    const events = new EventBus();
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    seedTx(store, "1shot-exec-1");

    const handler = oneShotWebhookHandler({ store, events, publicKeyB64 });
    // Confirmation lands first…
    handler(
      {
        body: signed(
          {
            ...baseEvent({
              transactionExecutionId: "1shot-exec-1",
              transactionReceipt: { transactionHash: "0xdeadbeef" },
            }),
            eventName: "TransactionExecutionSuccess",
          },
          privateKey,
        ),
      } as never,
      fakeRes() as never,
    );
    // …then a stale "submitted" arrives out of order.
    handler(
      {
        body: signed(
          {
            ...baseEvent({ transactionExecutionId: "1shot-exec-1" }),
            eventName: "TransactionExecutionSubmitted",
          },
          privateKey,
        ),
      } as never,
      fakeRes() as never,
    );

    // Only the confirmation emitted; the terminal state was not regressed.
    expect(log).toHaveLength(1);
    if (log[0]!.type === "transaction.updated") {
      expect(log[0]!.payload.status).toBe("confirmed");
    }
    expect(store.findTransactionByRelayerRef("1shot-exec-1")!.tx.status).toBe("confirmed");
  });

  it("advances through distinct states (submitted → confirmed), one emit each", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const store = new Store();
    const events = new EventBus();
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    // Seed as queued so 'submitted' is a real transition.
    const tx = seedTx(store, "1shot-exec-1");
    store.updateTransaction(tx.missionId, tx.id, { status: "queued" });

    const handler = oneShotWebhookHandler({ store, events, publicKeyB64 });
    handler(
      {
        body: signed(
          {
            ...baseEvent({ transactionExecutionId: "1shot-exec-1" }),
            eventName: "TransactionExecutionSubmitted",
          },
          privateKey,
        ),
      } as never,
      fakeRes() as never,
    );
    handler(
      {
        body: signed(
          {
            ...baseEvent({
              transactionExecutionId: "1shot-exec-1",
              transactionReceipt: { transactionHash: "0xabc123" },
            }),
            eventName: "TransactionExecutionSuccess",
          },
          privateKey,
        ),
      } as never,
      fakeRes() as never,
    );

    expect(log).toHaveLength(2);
    expect(log.map((e) => (e.type === "transaction.updated" ? e.payload.status : "")))
      .toEqual(["submitted", "confirmed"]);
  });

  it("acks 200 but emits nothing when no tx matches the relayerRef (mock path)", () => {
    const { privateKey, publicKeyB64 } = keypair();
    const events = new EventBus();
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));

    const handler = oneShotWebhookHandler({ store: new Store(), events, publicKeyB64 });
    const res = fakeRes();
    handler({ body: signed(baseEvent({ transactionExecutionId: "unknown" }), privateKey) } as never, res as never);

    expect(res.statusCode).toBe(200);
    expect(log).toHaveLength(0);
  });

  it("skips verification (dev) and warns when no public key is configured", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const handler = oneShotWebhookHandler({ store: new Store(), events: new EventBus() });
    const res = fakeRes();
    // Unsigned-but-well-formed payload is accepted in dev mode.
    handler({ body: { ...baseEvent(), signature: "ignored" } } as never, res as never);
    expect(res.statusCode).toBe(200);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
