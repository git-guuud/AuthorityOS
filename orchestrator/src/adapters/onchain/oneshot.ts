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
 * `fetch` is injected so the request/response contract is unit-testable offline
 * (a fake fetch). The live round-trip needs a funded escrow wallet + the
 * method-signature confirmed against the dashboard endpoint — tracked in
 * myTasks.md; this client encodes the documented v0 shapes.
 */

type FetchLike = typeof fetch;

/** JSON-serialize, rendering bigints as decimal strings (1Shot params carry uints). */
function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

export interface OneShotRelayConfig {
  apiKey: string;
  apiSecret: string;
  /** e.g. https://api.1shotapi.com/v0 */
  baseUrl: string;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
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
  private cached: CachedToken | null = null;

  constructor(cfg: OneShotRelayConfig) {
    this.apiKey = cfg.apiKey;
    this.apiSecret = cfg.apiSecret;
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  /** Exchange key/secret for a bearer token (cached until ~30s before expiry). */
  private async bearer(): Promise<string> {
    if (this.cached && Date.now() < this.cached.expiresAt) return this.cached.token;

    const res = await this.fetchImpl(`${this.baseUrl}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: toJson({
        grant_type: "client_credentials",
        client_id: this.apiKey,
        client_secret: this.apiSecret,
      }),
    });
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
    const res = await this.fetchImpl(
      `${this.baseUrl}/transactions/${methodId}/execute`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: toJson(memo ? { params, memo } : { params }),
      },
    );
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(
        `1Shot execute failed: HTTP ${res.status}${text ? ` — ${text.slice(0, 300)}` : ""}`,
      );
    }
    const body = (await res.json()) as {
      id?: string;
      transactionExecutionId?: string;
    };
    const executionId = body.transactionExecutionId ?? body.id;
    if (!executionId) {
      throw new Error("1Shot execute response missing execution id");
    }
    return { executionId };
  }
}
