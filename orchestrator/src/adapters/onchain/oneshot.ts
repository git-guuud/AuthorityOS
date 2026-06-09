/**
 * OneShotRelayClient — the gasless relay seam for the real DelegationPort.
 *
 * 1Shot's authenticated dev platform sponsors gas: you pre-configure a
 * "Transaction" endpoint in the dashboard (a contract + method + escrow wallet),
 * then trigger it over the API. Authority that must land on-chain — here, an
 * ERC-7710 `disableDelegation` (revocation) — is relayed through such an
 * endpoint, identified by `ONESHOT_DELEGATION_METHOD_ID`. 1Shot executes it from
 * its escrow wallet (paying the gas) and POSTs the status to our webhook
 * receiver (see webhooks/oneshot.ts), correlated by the execution id this client
 * returns.
 *
 * Auth is OAuth2 client_credentials (key/secret → bearer JWT), proven live by
 * `spike:oneshot`. The bearer is cached until shortly before expiry.
 *
 * ── Retries + idempotency ──────────────────────────────────────────────────
 * Network blips, 1Shot 5xx, and rate-limit (429) responses are transient: the
 * relay retries them with exponential backoff (bounded by `maxAttempts`). A 4xx
 * other than 429 is a permanent client error (bad params / auth) — we fail fast,
 * retrying it would just burn attempts. Because a retry can re-send a request the
 * server already processed (response lost, 5xx after the on-chain submit), every
 * `executeMethod` carries a stable **`Idempotency-Key`** derived from the request
 * body, so an idempotency-aware relayer collapses the retry onto the first
 * execution instead of double-submitting the on-chain tx. The key is identical
 * across attempts of one logical call and distinct across calls. (1Shot honoring
 * this header on its execute endpoint is unconfirmed against the live dashboard —
 * tracked in myTasks.md; the same-body key is a no-op if ignored, and the bearer
 * cache + 4xx fail-fast keep retries cheap regardless.)
 *
 * `fetch` is injected so the request/response contract is unit-testable offline
 * (a fake fetch); `sleep` is injected so backoff is instant under test. The live
 * round-trip needs a funded escrow wallet + the method-signature confirmed
 * against the dashboard endpoint — tracked in myTasks.md; this client encodes the
 * documented v0 shapes.
 */

import { createHash } from "node:crypto";

type FetchLike = typeof fetch;
type SleepLike = (ms: number) => Promise<void>;

/** JSON-serialize, rendering bigints as decimal strings (1Shot params carry uints). */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

/** Default sleep — real wall-clock backoff (overridden with a no-op in tests). */
const realSleep: SleepLike = (ms) => new Promise((r) => setTimeout(r, ms));

export interface OneShotRelayConfig {
  apiKey: string;
  apiSecret: string;
  /** e.g. https://api.1shotapi.com/v0 */
  baseUrl: string;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Total attempts per request (1 = no retry). Default 3. */
  maxAttempts?: number;
  /** First backoff delay; doubles each retry. Default 250ms. */
  baseDelayMs?: number;
  /** Injected for tests; defaults to a real setTimeout-backed sleep. */
  sleep?: SleepLike;
}

/** What a triggered execution gives us back — the id our webhook correlates on. */
export interface RelayExecution {
  /** 1Shot transactionExecutionId — stored as the tx `relayerRef`. */
  executionId: string;
}

interface CachedToken {
  token: string;
  /** epoch ms after which we must refresh. */
  expiresAt: number;
}

export class OneShotRelayClient {
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly sleep: SleepLike;
  private cached: CachedToken | null = null;

  constructor(cfg: OneShotRelayConfig) {
    this.apiKey = cfg.apiKey;
    this.apiSecret = cfg.apiSecret;
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.fetchImpl = cfg.fetchImpl ?? fetch;
    this.maxAttempts = Math.max(1, cfg.maxAttempts ?? 3);
    this.baseDelayMs = cfg.baseDelayMs ?? 250;
    this.sleep = cfg.sleep ?? realSleep;
  }

  /**
   * Fetch with bounded retry on transient failures: a thrown error (network) or
   * a 429 / 5xx response is retried with exponential backoff; a 4xx (other than
   * 429) returns immediately for the caller to reject. After the last attempt
   * the final response (or thrown error) is returned/propagated as-is.
   */
  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    label: string,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await this.fetchImpl(url, init);
        const transient = res.status === 429 || res.status >= 500;
        if (transient && attempt < this.maxAttempts) {
          await this.backoff(attempt, `${label} → HTTP ${res.status}`);
          continue;
        }
        return res;
      } catch (err) {
        if (attempt < this.maxAttempts) {
          await this.backoff(attempt, `${label} → ${(err as Error).message}`);
          continue;
        }
        throw err;
      }
    }
  }

  private async backoff(attempt: number, why: string): Promise<void> {
    const delay = this.baseDelayMs * 2 ** (attempt - 1);
    console.warn(
      `[1shot] ${why}; retrying (attempt ${attempt + 1}/${this.maxAttempts}) in ${delay}ms`,
    );
    await this.sleep(delay);
  }

  /** Exchange key/secret for a bearer token (cached until ~30s before expiry). */
  private async bearer(): Promise<string> {
    if (this.cached && Date.now() < this.cached.expiresAt) return this.cached.token;

    const res = await this.fetchWithRetry(
      `${this.baseUrl}/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: toJson({
          grant_type: "client_credentials",
          client_id: this.apiKey,
          client_secret: this.apiSecret,
        }),
      },
      "token exchange",
    );
    if (!res.ok) {
      throw new Error(`1Shot token exchange failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) {
      throw new Error("1Shot token response missing access_token");
    }
    const ttlMs = (body.expires_in ?? 3600) * 1000;
    this.cached = { token: body.access_token, expiresAt: Date.now() + ttlMs - 30_000 };
    return body.access_token;
  }

  /**
   * Trigger a pre-configured Transaction endpoint (a contract method) with named
   * params. Returns the execution id 1Shot will reference in its status webhook.
   *
   * `params` keys/shape must match the endpoint's configured ABI inputs (for
   * `disableDelegation`: the single `_delegation` struct). Confirm against the
   * dashboard endpoint — see myTasks.md.
   */
  async executeMethod(
    methodId: string,
    params: Record<string, unknown>,
    memo?: string,
  ): Promise<RelayExecution> {
    const token = await this.bearer();
    const body = toJson(memo ? { params, memo } : { params });
    // Stable across retries of this logical call (same body), distinct across
    // calls — so a retried execute is deduped, not double-submitted on-chain.
    const idempotencyKey = createHash("sha256")
      .update(`${methodId}:${body}`)
      .digest("hex");
    const res = await this.fetchWithRetry(
      `${this.baseUrl}/transactions/${methodId}/execute`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Idempotency-Key": idempotencyKey,
        },
        body,
      },
      `execute ${methodId}`,
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `1Shot execute failed: HTTP ${res.status}${text ? ` — ${text.slice(0, 300)}` : ""}`,
      );
    }
    const result = (await res.json()) as {
      id?: string;
      transactionExecutionId?: string;
    };
    const executionId = result.transactionExecutionId ?? result.id;
    if (!executionId) {
      throw new Error("1Shot execute response missing execution id");
    }
    return { executionId };
  }
}
