import { describe, expect, it, vi } from "vitest";
import { CAPABILITIES, CapabilityDataSource, createDataSources } from "./live.js";

const trendSpec = CAPABILITIES.find((c) => c.id === "trend-data")!;
const analyticsSpec = CAPABILITIES.find((c) => c.id === "analytics")!;

/** A CoinGecko /coins/markets entry with only the fields we consume. */
function geckoMarket(rank: number, change7d: number) {
  return {
    id: `coin-${rank}`,
    symbol: `c${rank}`,
    name: `Coin ${rank}`,
    current_price: 1000 / rank,
    market_cap: 1_000_000_000 / rank,
    market_cap_rank: rank,
    total_volume: 50_000_000 / rank,
    price_change_percentage_24h_in_currency: 1.234,
    price_change_percentage_7d_in_currency: change7d,
  };
}

const GECKO_FIXTURE = Array.from({ length: 10 }, (_, i) => geckoMarket(i + 1, i === 0 ? 0 : 5));

const LLAMA_CHAINS_FIXTURE = [
  { name: "Solana", tvl: 8_000_000_000 },
  { name: "Ethereum", tvl: 60_000_000_000 },
  { name: "Base", tvl: 12_000_000_000 },
  { name: "BSC", tvl: 6_000_000_000 },
  { name: "Arbitrum", tvl: 4_000_000_000 },
  { name: "Tron", tvl: 5_000_000_000 },
  { name: "Broken", tvl: Number.NaN },
];

/**
 * 400 days of daily TVL ending today: latest 120e9, exactly 100e9 thirty days
 * earlier, exactly 80e9 a year earlier — so growth is 20% / 50% on the nose.
 */
function llamaHistoryFixture() {
  const latestDate = Math.floor(Date.now() / 1000 / 86_400) * 86_400;
  const points: Array<{ date: number; tvl: number }> = [];
  for (let back = 399; back >= 0; back--) {
    const tvl =
      back === 0 ? 120e9 : back === 30 ? 100e9 : back === 365 ? 80e9 : 90e9;
    points.push({ date: latestDate - back * 86_400, tvl });
  }
  return points;
}

/** Fake fetch serving canned upstream JSON by URL substring. */
function fakeFetch(routes: Record<string, unknown>): typeof fetch {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    for (const [match, data] of Object.entries(routes)) {
      if (url.includes(match)) {
        return new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json" },
        });
      }
    }
    throw new Error(`unmatched url: ${url}`);
  }) as unknown as typeof fetch;
}

const happyRoutes = {
  "api.coingecko.com": GECKO_FIXTURE,
  "/v2/chains": LLAMA_CHAINS_FIXTURE,
  "/v2/historicalChainTvl": llamaHistoryFixture(),
};

describe("trend-data live reshape (CoinGecko)", () => {
  it("maps the top assets into signals with real price/momentum numbers", async () => {
    const source = new CapabilityDataSource(trendSpec, { fetchImpl: fakeFetch(happyRoutes) });
    const payload = (await source.get()) as Record<string, any>;

    expect(payload.capability).toBe("Premium Trend Data Feed");
    expect(payload.source).toMatchObject({ live: true });
    expect(payload.signals).toHaveLength(8); // top 8 of the 10 returned
    expect(payload.signals[0]).toMatchObject({
      asset: "Coin 1 (C1)",
      priceUsd: 1000,
      marketCapUsd: 1_000_000_000,
      volume24hUsd: 50_000_000,
      change24hPct: 1.23,
      change7dPct: 0,
      momentum: 0.5, // flat 7d week maps to mid-scale
      confidence: "high", // rank 1
    });
    expect(payload.signals[3].confidence).toBe("medium"); // rank 4
    expect(payload.signals[7].confidence).toBe("low"); // rank 8
    expect(JSON.stringify(payload)).not.toContain("CANNED");
  });

  it("rejects an empty market list instead of selling a hollow payload", async () => {
    const source = new CapabilityDataSource(trendSpec, {
      fetchImpl: fakeFetch({ "api.coingecko.com": [] }),
    });
    await expect(source.get()).rejects.toThrow(/no assets/);
  });
});

describe("analytics live reshape (DefiLlama)", () => {
  it("reports total TVL, 30d/1y growth, and the top chains sorted by TVL", async () => {
    const source = new CapabilityDataSource(analyticsSpec, { fetchImpl: fakeFetch(happyRoutes) });
    const payload = (await source.get()) as Record<string, any>;

    expect(payload.capability).toBe("Market Analytics");
    expect(payload.totalTvlUsd).toBe(120e9);
    expect(payload.tvlGrowth30dPct).toBe(20); // 100e9 → 120e9
    expect(payload.tvlGrowth1yPct).toBe(50); // 80e9 → 120e9
    expect(payload.topChainsByTvl).toEqual([
      { chain: "Ethereum", tvlUsd: 60_000_000_000 },
      { chain: "Base", tvlUsd: 12_000_000_000 },
      { chain: "Solana", tvlUsd: 8_000_000_000 },
      { chain: "BSC", tvlUsd: 6_000_000_000 },
      { chain: "Tron", tvlUsd: 5_000_000_000 },
    ]);
    expect(JSON.stringify(payload)).not.toContain("CANNED");
  });

  it("returns null growth when the history is too short to cover the window", async () => {
    const shortHistory = llamaHistoryFixture().slice(-60); // only ~60 days
    const source = new CapabilityDataSource(analyticsSpec, {
      fetchImpl: fakeFetch({ ...happyRoutes, "/v2/historicalChainTvl": shortHistory }),
    });
    const payload = (await source.get()) as Record<string, any>;
    expect(payload.tvlGrowth30dPct).toBe(20);
    expect(payload.tvlGrowth1yPct).toBeNull();
  });
});

describe("caching + resilience", () => {
  it("serves from the fresh cache within the TTL (one upstream fetch)", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const source = new CapabilityDataSource(trendSpec, { fetchImpl, freshTtlMs: 60_000 });
    const first = await source.get();
    const second = await source.get();
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refetches once the TTL has passed", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const source = new CapabilityDataSource(trendSpec, { fetchImpl, freshTtlMs: 0 });
    await source.get();
    await source.get();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("falls back to the last good payload labeled stale when the upstream dies", async () => {
    let healthy = true;
    const good = fakeFetch(happyRoutes);
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      if (!healthy) throw new Error("upstream down");
      return good(input, init);
    }) as typeof fetch;

    const source = new CapabilityDataSource(trendSpec, { fetchImpl, freshTtlMs: 0 });
    const live = (await source.get()) as Record<string, any>;
    expect(live.stale).toBeUndefined();

    healthy = false;
    const fallback = (await source.get()) as Record<string, any>;
    expect(fallback.stale).toBe(true);
    expect(fallback.staleNote).toMatch(/last good live snapshot/);
    expect(fallback.signals).toEqual(live.signals); // the cached real numbers
  });

  it("treats a non-2xx upstream response as a failure", async () => {
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
    const source = new CapabilityDataSource(trendSpec, { fetchImpl });
    await expect(source.get()).rejects.toThrow(/HTTP 429/);
  });

  it("aborts a hung upstream via the request timeout", async () => {
    const fetchImpl = ((_input: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const source = new CapabilityDataSource(trendSpec, { fetchImpl, timeoutMs: 25 });
    await expect(source.get()).rejects.toThrow(/timeout|timed out|abort/i);
  });

  it("throws when the upstream fails and no snapshot exists yet", async () => {
    const fetchImpl = (async () => {
      throw new Error("network unreachable");
    }) as typeof fetch;
    const source = new CapabilityDataSource(trendSpec, { fetchImpl });
    await expect(source.get()).rejects.toThrow(/network unreachable/);
  });
});

describe("createDataSources", () => {
  it("builds one source per catalog capability", () => {
    const sources = createDataSources({ fetchImpl: fakeFetch(happyRoutes) });
    expect([...sources.keys()].sort()).toEqual(["analytics", "trend-data"]);
  });
});
