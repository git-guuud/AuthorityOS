/**
 * The capability catalog this service sells behind x402 paywalls — backed by
 * LIVE public market data, fetched from the upstream at request time. Both the
 * authority mechanics (x402 402-challenge → pay → settle) and the work product
 * (the data each endpoint returns) are real: a paid request returns numbers
 * that change with the actual market.
 *
 * Upstreams (free, keyless):
 *  - CoinGecko `/coins/markets` → "Premium Trend Data Feed" (top assets with
 *    24h/7d momentum). Free tier is rate-limited (~10 req/min/IP), which the
 *    fresh-TTL cache absorbs during rehearsals.
 *  - DefiLlama `/v2/chains` + `/v2/historicalChainTvl` → "Market Analytics"
 *    (total DeFi TVL, 30d/1y growth, top chains).
 *
 * Resilience: every upstream call carries an abort timeout, and each
 * capability keeps its last good payload — if the upstream fails mid-demo the
 * route serves that snapshot explicitly labeled `stale: true` instead of
 * breaking a paid request.
 */

export interface CapabilitySpec {
  id: string;
  name: string;
  route: `/${string}`;
  priceUsd: string; // x402 "$" price string, e.g. "$0.50"
  description: string;
  /** Fetch the live upstream(s) and reshape into the payload. Throws on upstream failure. */
  fetchLive: (fetchJson: FetchJson) => Promise<Record<string, unknown>>;
}

/** GET a URL and parse JSON; implementations enforce the abort timeout. */
export type FetchJson = (url: string) => Promise<unknown>;

const COINGECKO_MARKETS_URL =
  "https://api.coingecko.com/api/v3/coins/markets" +
  "?vs_currency=usd&order=market_cap_desc&per_page=10&page=1" +
  "&price_change_percentage=24h,7d";
const DEFILLAMA_CHAINS_URL = "https://api.llama.fi/v2/chains";
const DEFILLAMA_TVL_HISTORY_URL = "https://api.llama.fi/v2/historicalChainTvl";

interface CoinGeckoMarket {
  id: string;
  symbol: string;
  name: string;
  current_price: number;
  market_cap: number;
  market_cap_rank: number;
  total_volume: number;
  price_change_percentage_24h_in_currency: number | null;
  price_change_percentage_7d_in_currency: number | null;
}

interface LlamaChain {
  name: string;
  tvl: number;
}

interface LlamaTvlPoint {
  date: number; // unix seconds, daily
  tvl: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

/**
 * Normalize a 7-day price change into a 0..1 momentum score: −25%..+25% maps
 * linearly onto 0..1, so 0.5 = flat week. A derived convenience for ranking —
 * the raw percentages it comes from are in the same signal.
 */
const momentumScore = (change7dPct: number): number =>
  round2(clamp01((change7dPct + 25) / 50));

async function fetchTrendData(fetchJson: FetchJson): Promise<Record<string, unknown>> {
  const markets = (await fetchJson(COINGECKO_MARKETS_URL)) as CoinGeckoMarket[];
  if (!Array.isArray(markets) || markets.length === 0) {
    throw new Error("CoinGecko /coins/markets returned no assets");
  }
  return {
    capability: "Premium Trend Data Feed",
    generatedAt: new Date().toISOString(),
    source: { name: "CoinGecko /coins/markets", url: COINGECKO_MARKETS_URL, live: true },
    market: "crypto majors (top assets by market cap)",
    signals: markets.slice(0, 8).map((m) => ({
      asset: `${m.name} (${m.symbol.toUpperCase()})`,
      priceUsd: m.current_price,
      marketCapUsd: m.market_cap,
      volume24hUsd: m.total_volume,
      change24hPct: round2(m.price_change_percentage_24h_in_currency ?? 0),
      change7dPct: round2(m.price_change_percentage_7d_in_currency ?? 0),
      momentum: momentumScore(m.price_change_percentage_7d_in_currency ?? 0),
      // Liquidity/data-depth bucket by market-cap rank, not a model output.
      confidence: m.market_cap_rank <= 3 ? "high" : m.market_cap_rank <= 7 ? "medium" : "low",
    })),
  };
}

/** Percentage change from the history point closest to `daysBack` before the latest. */
function tvlGrowthPct(history: LlamaTvlPoint[], daysBack: number): number | null {
  const latest = history[history.length - 1];
  if (!latest) return null;
  const target = latest.date - daysBack * 86_400;
  let then: LlamaTvlPoint | undefined;
  for (const point of history) {
    if (!then || Math.abs(point.date - target) < Math.abs(then.date - target)) then = point;
  }
  // Demand the match lands within a week of the target so a short history
  // can't masquerade as a year of growth.
  if (!then || then.tvl <= 0 || Math.abs(then.date - target) > 7 * 86_400) return null;
  return round2((latest.tvl / then.tvl - 1) * 100);
}

async function fetchAnalytics(fetchJson: FetchJson): Promise<Record<string, unknown>> {
  const [chains, history] = (await Promise.all([
    fetchJson(DEFILLAMA_CHAINS_URL),
    fetchJson(DEFILLAMA_TVL_HISTORY_URL),
  ])) as [LlamaChain[], LlamaTvlPoint[]];
  if (!Array.isArray(chains) || chains.length === 0) {
    throw new Error("DefiLlama /v2/chains returned no chains");
  }
  if (!Array.isArray(history) || history.length === 0) {
    throw new Error("DefiLlama /v2/historicalChainTvl returned no history");
  }
  const latest = history[history.length - 1]!;
  return {
    capability: "Market Analytics",
    generatedAt: new Date().toISOString(),
    source: {
      name: "DefiLlama",
      urls: [DEFILLAMA_CHAINS_URL, DEFILLAMA_TVL_HISTORY_URL],
      live: true,
    },
    market: "DeFi (all chains, total value locked)",
    totalTvlUsd: Math.round(latest.tvl),
    asOf: new Date(latest.date * 1000).toISOString(),
    tvlGrowth30dPct: tvlGrowthPct(history, 30),
    tvlGrowth1yPct: tvlGrowthPct(history, 365),
    topChainsByTvl: [...chains]
      .filter((c) => Number.isFinite(c.tvl))
      .sort((a, b) => b.tvl - a.tvl)
      .slice(0, 5)
      .map((c) => ({ chain: c.name, tvlUsd: Math.round(c.tvl) })),
  };
}

export const CAPABILITIES: CapabilitySpec[] = [
  {
    id: "trend-data",
    name: "Premium Trend Data Feed",
    route: "/capabilities/trend-data",
    priceUsd: "$0.50",
    description:
      "Live market trend signals: top crypto assets with price, volume, and 24h/7d momentum (CoinGecko).",
    fetchLive: fetchTrendData,
  },
  {
    id: "analytics",
    name: "Market Analytics",
    route: "/capabilities/analytics",
    priceUsd: "$0.25",
    description:
      "Live aggregate market analytics: total DeFi TVL, 30d/1y growth, top chains (DefiLlama).",
    fetchLive: fetchAnalytics,
  },
];

export interface DataSourceOptions {
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-upstream-request abort timeout. Default 8s. */
  timeoutMs?: number;
  /**
   * Serve the cached payload without refetching when younger than this —
   * absorbs CoinGecko's free-tier rate limit across rehearsal runs. Default 60s.
   */
  freshTtlMs?: number;
}

/**
 * One capability's live data with caching: fresh-TTL reuse, refetch after,
 * and the last good payload as a clearly labeled `stale: true` fallback when
 * the upstream fails. Throws only when there is no cache to fall back on
 * (i.e. the upstream has never answered).
 */
export class CapabilityDataSource {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly freshTtlMs: number;
  private lastGood?: { payload: Record<string, unknown>; fetchedAt: number };

  constructor(
    readonly spec: CapabilitySpec,
    options: DataSourceOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.freshTtlMs = options.freshTtlMs ?? 60_000;
  }

  private readonly fetchJson: FetchJson = async (url) => {
    const res = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
    return res.json();
  };

  async get(): Promise<Record<string, unknown>> {
    if (this.lastGood && Date.now() - this.lastGood.fetchedAt < this.freshTtlMs) {
      return this.lastGood.payload;
    }
    try {
      const payload = await this.spec.fetchLive(this.fetchJson);
      this.lastGood = { payload, fetchedAt: Date.now() };
      return payload;
    } catch (err) {
      if (this.lastGood) {
        console.warn(
          `[capabilities] upstream failed for ${this.spec.id}, serving stale cache:`,
          err instanceof Error ? err.message : err,
        );
        return {
          ...this.lastGood.payload,
          stale: true,
          staleNote:
            "Upstream data source unavailable — serving the last good live snapshot.",
          staleAsOf: new Date(this.lastGood.fetchedAt).toISOString(),
        };
      }
      throw err;
    }
  }
}

/** Build one {@link CapabilityDataSource} per catalog entry, keyed by capability id. */
export function createDataSources(
  options: DataSourceOptions = {},
): Map<string, CapabilityDataSource> {
  return new Map(CAPABILITIES.map((spec) => [spec.id, new CapabilityDataSource(spec, options)]));
}
