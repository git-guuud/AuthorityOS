/**
 * The x402-gated CoinGecko proxy this service sells. Instead of a fixed menu of
 * canned reports, the seller is a *metered proxy* in front of CoinGecko's public
 * REST API: a buyer pays one flat per-call price (the real x402 402-challenge →
 * pay → facilitator-settle handshake) and then chooses WHICH CoinGecko dataset
 * it pulls. Both halves are real — the authority mechanics (delegated x402
 * payment) and the work product (live CoinGecko JSON that moves with the market).
 *
 * Not an open relay: only the GET endpoints in {@link ALLOWED_PATH_PATTERNS}
 * are forwarded. The brain (orchestrator) emits paths within this set; the proxy
 * re-validates every request independently (defense in depth) and rejects
 * anything else with a 400 — so a paid request can only ever reach CoinGecko.
 *
 * Resilience: every upstream call carries an abort timeout and a per-path
 * fresh-TTL cache (CoinGecko's free tier is ~10–30 req/min/IP). If CoinGecko
 * fails mid-demo the proxy serves THAT path's last good snapshot, explicitly
 * labeled `stale: true`, instead of breaking a PAID request.
 */

const COINGECKO_BASE = "https://api.coingecko.com/api/v3";

/** Flat price for one proxied CoinGecko call (x402 "$" price string). */
export const PROXY_PRICE_USD = "$0.05";

/** Public base path the proxy is mounted at (wildcard `${PROXY_BASE}/*`). */
export const PROXY_BASE = "/coingecko";

/**
 * The exact CoinGecko GET endpoints the proxy will forward. Patterns match the
 * path AFTER `${PROXY_BASE}/` (no leading slash, query string already stripped).
 * `[^/]+` stands in for a single dynamic segment such as a coin id.
 */
export const ALLOWED_PATH_PATTERNS: readonly RegExp[] = [
  /^simple\/price$/,
  /^simple\/supported_vs_currencies$/,
  /^coins\/markets$/,
  /^coins\/list$/,
  /^coins\/categories$/,
  /^coins\/[^/]+$/, // coin detail, e.g. coins/bitcoin
  /^coins\/[^/]+\/market_chart$/,
  /^coins\/[^/]+\/ohlc$/,
  /^search\/trending$/,
  /^search$/,
  /^global$/,
  /^global\/decentralized_finance_defi$/,
];

/**
 * Discovery metadata: the datasets a buyer can pull through the proxy, with an
 * example resolved path each. Illustrative — the buyer may send any allowlisted
 * path; this just documents the menu on `GET ${PROXY_BASE}` and `/capabilities`.
 */
export interface ProxyDataset {
  id: string;
  name: string;
  description: string;
  examplePath: string;
}

export const PROXY_DATASETS: readonly ProxyDataset[] = [
  {
    id: "coins-markets",
    name: "Coin markets",
    description: "Top coins by market cap with price, volume, and 24h/7d change.",
    examplePath:
      "coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&price_change_percentage=24h,7d",
  },
  {
    id: "simple-price",
    name: "Simple price",
    description: "Spot price (+24h change, market cap) for specific coin ids.",
    examplePath: "simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true",
  },
  {
    id: "coin-detail",
    name: "Coin detail",
    description: "Full profile for one coin: description, links, and market data.",
    examplePath: "coins/bitcoin?localization=false&tickers=false&market_data=true",
  },
  {
    id: "market-chart",
    name: "Market chart",
    description: "Historical price/volume/market-cap series for one coin.",
    examplePath: "coins/bitcoin/market_chart?vs_currency=usd&days=30",
  },
  {
    id: "trending",
    name: "Trending",
    description: "The coins trending on CoinGecko search right now.",
    examplePath: "search/trending",
  },
  {
    id: "categories",
    name: "Categories",
    description: "Market data grouped by category (e.g. gaming, AI, RWA).",
    examplePath: "coins/categories?order=market_cap_desc",
  },
  {
    id: "global",
    name: "Global market",
    description: "Total market cap, 24h volume, BTC dominance, and DeFi share.",
    examplePath: "global",
  },
];

/** A request rejected for a path the proxy will not forward (HTTP 400). */
export class DisallowedPathError extends Error {
  constructor(readonly path: string) {
    super(`CoinGecko proxy will not forward "${path}" — not in the allowlist`);
    this.name = "DisallowedPathError";
  }
}

/**
 * Normalize the wildcard remainder of a proxy request into a clean CoinGecko
 * path, or `null` if it is malformed / not allowlisted. Strips leading and
 * trailing slashes, rejects traversal (`..`) and stray protocol/host injection,
 * then checks the result against {@link ALLOWED_PATH_PATTERNS}.
 */
export function normalizeProxyPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  // Drop any query/hash (matched separately) and surrounding slashes.
  const path = raw.split(/[?#]/)[0]!.replace(/^\/+|\/+$/g, "");
  if (path.length === 0) return null;
  // No traversal, no scheme/host injection, no backslashes.
  if (path.includes("..") || path.includes("//") || path.includes("\\") || /:/.test(path)) {
    return null;
  }
  // Only the limited charset CoinGecko paths actually use.
  if (!/^[A-Za-z0-9._\-/]+$/.test(path)) return null;
  return ALLOWED_PATH_PATTERNS.some((re) => re.test(path)) ? path : null;
}

/** GET a URL and parse JSON; implementations enforce the abort timeout. */
export type FetchJson = (url: string) => Promise<unknown>;

export interface ProxyOptions {
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-upstream-request abort timeout. Default 8s. */
  timeoutMs?: number;
  /**
   * Serve a path's cached payload without refetching when younger than this —
   * absorbs CoinGecko's free-tier rate limit across rehearsal runs. Default 60s.
   */
  freshTtlMs?: number;
  /** CoinGecko API key (optional — keyless works but is rate-limited). */
  apiKey?: string;
  /**
   * Header to send the key under: `x-cg-demo-api-key` (free Demo plan) or
   * `x-cg-pro-api-key` (paid). Default `x-cg-demo-api-key`.
   */
  apiKeyHeader?: string;
  /**
   * Retries on a *transient* upstream failure (HTTP 429 rate-limit or 5xx) before
   * giving up. CoinGecko's keyless free tier 429s under bursty demo traffic, so a
   * short backoff usually clears it without failing a PAID request. Default 2
   * (→ 3 attempts). 4xx other than 429 (e.g. 404) is never retried.
   */
  maxRetries?: number;
  /** Backoff base (ms) between retries; doubles each attempt. Default 600. */
  retryBaseMs?: number;
  /** Injectable delay for tests (so retries don't actually sleep). */
  sleepImpl?: (ms: number) => Promise<void>;
}

/** The envelope a proxied call returns — CoinGecko's body under `data`, wrapped with live provenance. */
export interface ProxyResult {
  provider: "CoinGecko";
  endpoint: string;
  query: string;
  url: string;
  fetchedAt: string;
  live: boolean;
  data: unknown;
  stale?: true;
  staleNote?: string;
  staleAsOf?: string;
}

/**
 * The CoinGecko proxy with per-path caching: fresh-TTL reuse, refetch after,
 * and each path's last good payload as a clearly labeled `stale: true` fallback
 * when the upstream fails. Throws only when a path has no cache to fall back on
 * (its upstream has never answered) or the path is not allowlisted.
 */
export class CoinGeckoProxy {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly freshTtlMs: number;
  private readonly apiKey?: string;
  private readonly apiKeyHeader: string;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly cache = new Map<string, { result: ProxyResult; fetchedAt: number }>();

  constructor(options: ProxyOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.freshTtlMs = options.freshTtlMs ?? 60_000;
    this.apiKey = options.apiKey?.trim() || undefined;
    this.apiKeyHeader = options.apiKeyHeader?.trim() || "x-cg-demo-api-key";
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.retryBaseMs = Math.max(0, options.retryBaseMs ?? 600);
    this.sleep =
      options.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  private readonly fetchJson: FetchJson = async (url) => {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.apiKey) headers[this.apiKeyHeader] = this.apiKey;

    for (let attempt = 0; ; attempt++) {
      const res = await this.fetchImpl(url, {
        signal: AbortSignal.timeout(this.timeoutMs),
        headers,
      });
      if (res.ok) return res.json();

      // Only a rate-limit (429) or server error (5xx) is worth retrying — a 404
      // or other 4xx will not change, so fail fast (and let the caller's
      // category-strip / stale-cache fallbacks handle it).
      const transient = res.status === 429 || res.status >= 500;
      if (!transient || attempt >= this.maxRetries) {
        throw new Error(`${url} → HTTP ${res.status}`);
      }

      // Honor Retry-After when present (seconds), else exponential backoff. Cap
      // the wait so a paid request can't hang the buyer indefinitely.
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1_000, 5_000)
          : this.retryBaseMs * 2 ** attempt;
      console.warn(
        `[capabilities] CoinGecko HTTP ${res.status} for ${url} — retry ${attempt + 1}/${this.maxRetries} in ${waitMs}ms`,
      );
      await this.sleep(waitMs);
    }
  };

  /**
   * Forward one allowlisted CoinGecko GET. `path` is the normalized path (no
   * leading slash); `query` is the raw query string (without `?`). Throws
   * {@link DisallowedPathError} for a path outside the allowlist.
   */
  async fetchDataset(path: string, query = ""): Promise<ProxyResult> {
    const normalized = normalizeProxyPath(path);
    if (!normalized) throw new DisallowedPathError(path);

    const cacheKey = query ? `${normalized}?${query}` : normalized;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < this.freshTtlMs) {
      return cached.result;
    }

    const url = `${COINGECKO_BASE}/${normalized}${query ? `?${query}` : ""}`;
    try {
      const data = await this.fetchJson(url);
      const result: ProxyResult = {
        provider: "CoinGecko",
        endpoint: normalized,
        query,
        url,
        fetchedAt: new Date().toISOString(),
        live: true,
        data,
      };
      this.cache.set(cacheKey, { result, fetchedAt: Date.now() });
      return result;
    } catch (err) {
      // Defense in depth: a `coins/markets` call only 404s when its `category`
      // filter is an id CoinGecko doesn't recognize. Rather than fail a PAID
      // request, strip the category and retry once — the un-filtered top-markets
      // call is always valid, so the buyer still gets live data.
      const droppable = /(^|&)category=/.test(query);
      if (droppable && normalized === "coins/markets") {
        const stripped = query
          .split("&")
          .filter((p) => !p.startsWith("category="))
          .join("&");
        if (stripped !== query) {
          console.warn(
            `[capabilities] coins/markets category filter failed, retrying without it:`,
            err instanceof Error ? err.message : err,
          );
          return this.fetchDataset(normalized, stripped);
        }
      }
      if (cached) {
        console.warn(
          `[capabilities] CoinGecko upstream failed for ${cacheKey}, serving stale cache:`,
          err instanceof Error ? err.message : err,
        );
        return {
          ...cached.result,
          live: false,
          stale: true,
          staleNote: "CoinGecko upstream unavailable — serving the last good live snapshot.",
          staleAsOf: new Date(cached.fetchedAt).toISOString(),
        };
      }
      throw err;
    }
  }
}
