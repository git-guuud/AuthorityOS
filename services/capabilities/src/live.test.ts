import { describe, expect, it, vi } from "vitest";
import {
  ALLOWED_PATH_PATTERNS,
  CoinGeckoProxy,
  DisallowedPathError,
  normalizeProxyPath,
  PROXY_DATASETS,
} from "./live.js";

/** A CoinGecko /coins/markets entry with only the fields a buyer might read. */
function geckoMarket(rank: number) {
  return {
    id: `coin-${rank}`,
    symbol: `c${rank}`,
    name: `Coin ${rank}`,
    current_price: 1000 / rank,
    market_cap: 1_000_000_000 / rank,
    market_cap_rank: rank,
  };
}

const MARKETS_FIXTURE = Array.from({ length: 5 }, (_, i) => geckoMarket(i + 1));
const GLOBAL_FIXTURE = { data: { total_market_cap: { usd: 2.5e12 }, market_cap_percentage: { btc: 54.3 } } };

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
  "/coins/markets": MARKETS_FIXTURE,
  "/global": GLOBAL_FIXTURE,
};

describe("normalizeProxyPath (allowlist + sanitization)", () => {
  it("accepts allowlisted CoinGecko paths and strips wrapping slashes", () => {
    expect(normalizeProxyPath("coins/markets")).toBe("coins/markets");
    expect(normalizeProxyPath("/coins/markets/")).toBe("coins/markets");
    expect(normalizeProxyPath("simple/price")).toBe("simple/price");
    expect(normalizeProxyPath("coins/bitcoin")).toBe("coins/bitcoin");
    expect(normalizeProxyPath("coins/bitcoin/market_chart")).toBe("coins/bitcoin/market_chart");
    expect(normalizeProxyPath("search/trending")).toBe("search/trending");
    expect(normalizeProxyPath("global")).toBe("global");
  });

  it("rejects non-allowlisted, traversal, and injection paths", () => {
    expect(normalizeProxyPath("coins/bitcoin/tickers")).toBeNull(); // not allowlisted
    expect(normalizeProxyPath("admin/secrets")).toBeNull();
    expect(normalizeProxyPath("../etc/passwd")).toBeNull();
    expect(normalizeProxyPath("coins/../../x")).toBeNull();
    expect(normalizeProxyPath("https://evil.com/x")).toBeNull(); // ":" + host
    expect(normalizeProxyPath("coins//markets")).toBeNull();
    expect(normalizeProxyPath("")).toBeNull();
  });

  it("every advertised dataset's example path is allowlisted", () => {
    for (const ds of PROXY_DATASETS) {
      const path = ds.examplePath.split("?")[0]!;
      expect(
        ALLOWED_PATH_PATTERNS.some((re) => re.test(path)),
        `${ds.id} → ${path}`,
      ).toBe(true);
    }
  });
});

describe("CoinGeckoProxy.fetchDataset", () => {
  it("forwards an allowlisted path + query to CoinGecko and wraps the body with provenance", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl });
    const result = await proxy.fetchDataset("coins/markets", "vs_currency=usd&per_page=5");

    expect(result.provider).toBe("CoinGecko");
    expect(result.endpoint).toBe("coins/markets");
    expect(result.query).toBe("vs_currency=usd&per_page=5");
    expect(result.live).toBe(true);
    expect(result.url).toBe(
      "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&per_page=5",
    );
    expect(result.data).toEqual(MARKETS_FIXTURE);
  });

  it("forwards a different dataset (the buyer picks the path)", async () => {
    const proxy = new CoinGeckoProxy({ fetchImpl: fakeFetch(happyRoutes) });
    const result = await proxy.fetchDataset("global");
    expect(result.endpoint).toBe("global");
    expect(result.data).toEqual(GLOBAL_FIXTURE);
  });

  it("sends the API key header when configured", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl, apiKey: "secret-key" });
    await proxy.fetchDataset("global");
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining("/global"),
      expect.objectContaining({
        headers: expect.objectContaining({ "x-cg-demo-api-key": "secret-key" }),
      }),
    );
  });

  it("rejects a disallowed path before touching the network", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl });
    await expect(proxy.fetchDataset("admin/secrets")).rejects.toBeInstanceOf(DisallowedPathError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("caching + resilience", () => {
  it("serves a path from the fresh cache within the TTL (one upstream fetch)", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl, freshTtlMs: 60_000 });
    const first = await proxy.fetchDataset("coins/markets", "vs_currency=usd");
    const second = await proxy.fetchDataset("coins/markets", "vs_currency=usd");
    expect(second).toBe(first);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("caches per path+query, not globally", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl, freshTtlMs: 60_000 });
    await proxy.fetchDataset("coins/markets", "vs_currency=usd");
    await proxy.fetchDataset("global"); // different key → a second fetch
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("refetches once the TTL has passed", async () => {
    const fetchImpl = fakeFetch(happyRoutes);
    const proxy = new CoinGeckoProxy({ fetchImpl, freshTtlMs: 0 });
    await proxy.fetchDataset("global");
    await proxy.fetchDataset("global");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("falls back to that path's last good payload labeled stale when the upstream dies", async () => {
    let healthy = true;
    const good = fakeFetch(happyRoutes);
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      if (!healthy) throw new Error("upstream down");
      return good(input, init);
    }) as typeof fetch;

    const proxy = new CoinGeckoProxy({ fetchImpl, freshTtlMs: 0 });
    const live = await proxy.fetchDataset("coins/markets");
    expect(live.stale).toBeUndefined();
    expect(live.live).toBe(true);

    healthy = false;
    const fallback = await proxy.fetchDataset("coins/markets");
    expect(fallback.stale).toBe(true);
    expect(fallback.live).toBe(false);
    expect(fallback.staleNote).toMatch(/last good live snapshot/);
    expect(fallback.data).toEqual(live.data); // the cached real body
  });

  it("treats a non-2xx upstream response as a failure", async () => {
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
    const proxy = new CoinGeckoProxy({ fetchImpl });
    await expect(proxy.fetchDataset("global")).rejects.toThrow(/HTTP 429/);
  });

  it("aborts a hung upstream via the request timeout", async () => {
    const fetchImpl = ((_input: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const proxy = new CoinGeckoProxy({ fetchImpl, timeoutMs: 25 });
    await expect(proxy.fetchDataset("global")).rejects.toThrow(/timeout|timed out|abort/i);
  });

  it("throws when the upstream fails and no snapshot exists yet", async () => {
    const fetchImpl = (async () => {
      throw new Error("network unreachable");
    }) as typeof fetch;
    const proxy = new CoinGeckoProxy({ fetchImpl });
    await expect(proxy.fetchDataset("global")).rejects.toThrow(/network unreachable/);
  });
});
