import { describe, expect, it } from "vitest";
import type { Budget } from "@authorityos/shared";
import {
  ReasoningError,
  StructuredReasoningAdapter,
  compactSourceData,
  mapAgentActions,
  mapOrgGraph,
  mapReport,
  type CompleteArgs,
  type StructuredLLM,
} from "./core.js";

const MISSION_BUDGET = "50000000"; // 50 USDC (6dp)

function budget(allocated: string, spent = "0"): Budget {
  return {
    allocated,
    spent,
    remaining: (BigInt(allocated) - BigInt(spent)).toString(),
  };
}

describe("mapOrgGraph", () => {
  it("maps specialists onto graph nodes; manager holds the full cap; budgets from shares", () => {
    const graph = mapOrgGraph(
      {
        summary: "Two specialists.",
        specialists: [
          { role: "Research Agent", objective: "gather data", budgetShare: 0.6 },
          { role: "Writer Agent", objective: "draft brief", budgetShare: 0.2 },
        ],
      },
      MISSION_BUDGET,
    );

    expect(graph.summary).toBe("Two specialists.");
    expect(graph.managerBudget).toBe(MISSION_BUDGET);
    expect(graph.nodes.map((n) => [n.role, n.budget])).toEqual([
      ["Research Agent", "30000000"], // 60%
      ["Writer Agent", "10000000"], //   20%
    ]);
    // Each specialist becomes a valid flat node: a stable slug id, no deps, a
    // default capability (the live brain's graph is flat until Task C).
    expect(graph.nodes.map((n) => n.id)).toEqual(["research-agent", "writer-agent"]);
    expect(graph.nodes.every((n) => n.dependsOn.length === 0)).toBe(true);
    expect(graph.nodes.every((n) => n.capabilities.length > 0)).toBe(true);
  });

  it("keeps node ids unique even when roles collide", () => {
    const graph = mapOrgGraph(
      {
        summary: "Same role twice.",
        specialists: [
          { role: "Analyst", objective: "a", budgetShare: 0.3 },
          { role: "Analyst", objective: "b", budgetShare: 0.3 },
        ],
      },
      MISSION_BUDGET,
    );
    const ids = graph.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length); // all unique — edges need that
  });

  it("normalizes shares that sum past 1 so the manager never over-delegates", () => {
    const graph = mapOrgGraph(
      {
        summary: "Greedy shares.",
        specialists: [
          { role: "A", objective: "x", budgetShare: 0.8 },
          { role: "B", objective: "y", budgetShare: 0.8 }, // total 1.6 → scale 0.625
        ],
      },
      MISSION_BUDGET,
    );

    const total = graph.nodes.reduce((s, x) => s + BigInt(x.budget), 0n);
    expect(total).toBeLessThanOrEqual(BigInt(MISSION_BUDGET));
    // Each gets 0.8/1.6 = 50% → 25_000_000.
    expect(graph.nodes.map((n) => n.budget)).toEqual(["25000000", "25000000"]);
  });

  it("clamps out-of-range and non-numeric shares to [0, 1]", () => {
    const graph = mapOrgGraph(
      {
        summary: "Weird shares.",
        specialists: [
          { role: "Neg", objective: "x", budgetShare: -0.5 }, // → 0
          { role: "Huge", objective: "y", budgetShare: 5 }, //    → 1
        ],
      },
      MISSION_BUDGET,
    );
    // total clamped = 0 + 1 = 1, no normalization.
    expect(graph.nodes.map((n) => n.budget)).toEqual(["0", "50000000"]);
  });

  it("rejects malformed plans", () => {
    expect(() => mapOrgGraph(null, MISSION_BUDGET)).toThrow(ReasoningError);
    expect(() => mapOrgGraph({ specialists: [] }, MISSION_BUDGET)).toThrow(/summary/);
    expect(() =>
      mapOrgGraph({ summary: "ok", specialists: [] }, MISSION_BUDGET),
    ).toThrow(/non-empty/);
    expect(() =>
      mapOrgGraph(
        { summary: "ok", specialists: [{ role: "A", budgetShare: 0.5 }] },
        MISSION_BUDGET,
      ),
    ).toThrow(/role\/objective/);
  });
});

describe("mapAgentActions", () => {
  const agentBudget = budget("20000000"); // 20 USDC
  const SELLER = "http://seller.test"; // injected so endpoints are deterministic

  it("prices a buy at the seller's flat fee and a sub-budget from shares; endpoint hits the real proxy", () => {
    const actions = mapAgentActions(
      {
        actions: [
          { type: "buy-capability", name: "Top markets", dataset: "coins-markets" },
          {
            type: "spawn-subagent",
            role: "Trend Specialist",
            objective: "deep dive",
            budgetShare: 0.3,
          },
          { type: "report-done", summary: "done" },
        ],
      },
      agentBudget,
      SELLER,
    );

    expect(actions).toEqual([
      {
        type: "buy-capability",
        name: "Top markets",
        // A real, allowlisted proxy route — what the x402 buyer will GET.
        endpoint:
          "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d",
        // The seller's flat metered fee ($0.05 USDC = 50000 base units), not a share.
        price: "50000",
      },
      {
        type: "spawn-subagent",
        role: "Trend Specialist",
        objective: "deep dive",
        budget: "6000000", // 30% of 20 USDC
      },
      { type: "report-done", summary: "done" },
    ]);
  });

  it("composes the dataset + query the model chose (the buyer picks the data)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "Prices",
            dataset: "simple-price",
            query: { coinIds: "Bitcoin, Ethereum!" }, // sanitized to a safe id list
            priceShare: 0.1,
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/simple/price?ids=bitcoin,ethereum&vs_currencies=usd&include_24hr_change=true&include_market_cap=true",
    });
  });

  it("falls back to top markets when a dataset is missing its required param", () => {
    const actions = mapAgentActions(
      // coin-detail needs a coinId; without one the buyer still lands on a real route.
      { actions: [{ type: "buy-capability", name: "X", dataset: "coin-detail", priceShare: 0.1 }] },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d",
    });
  });

  it("drops a hallucinated coin id and falls back to top markets (no post-payment 404)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          // The model invented a slug that doesn't exist on CoinGecko.
          {
            type: "buy-capability",
            name: "AI coin detail",
            dataset: "coin-detail",
            query: { coinId: "ai-crypto-2026" },
            priceShare: 0.1,
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d",
    });
  });

  it("keeps only known coin ids for simple-price, dropping invented ones", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "Prices",
            dataset: "simple-price",
            query: { coinIds: "bitcoin, made-up-coin, litecoin" },
            priceShare: 0.1,
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/simple/price?ids=bitcoin,litecoin&vs_currencies=usd&include_24hr_change=true&include_market_cap=true",
    });
  });

  it("falls back to top markets when every simple-price id is invented", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "Prices",
            dataset: "simple-price",
            query: { coinIds: "ai-crypto-2026, foo-bar-token" },
            priceShare: 0.1,
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d",
    });
  });

  it("maps a short category term to the real CoinGecko category id", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "AI tokens",
            dataset: "coins-markets",
            query: { category: "ai" },
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d&category=artificial-intelligence",
    });
  });

  it("drops an unknown category so the buyer lands on valid top markets (no 404)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "Mystery sector",
            dataset: "coins-markets",
            query: { category: "totally-made-up-sector" },
          },
        ],
      },
      agentBudget,
      SELLER,
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint:
        "http://seller.test/coingecko/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=10&page=1&price_change_percentage=24h,7d",
    });
  });

  it("appends a report-done when the model omits one", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "X", dataset: "global", priceShare: 0.1 }] },
      agentBudget,
      SELLER,
    );
    expect(actions.at(-1)).toEqual({ type: "report-done", summary: "Done." });
  });

  it("truncates anything after the first report-done (clean termination)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          { type: "report-done", summary: "first" },
          { type: "spawn-subagent", role: "Ghost", objective: "never", budgetShare: 0.9 },
        ],
      },
      agentBudget,
    );
    expect(actions).toEqual([{ type: "report-done", summary: "first" }]);
  });

  it("rejects malformed action payloads", () => {
    expect(() => mapAgentActions({}, agentBudget)).toThrow(/actions/);
    expect(() =>
      mapAgentActions({ actions: [{ type: "buy-capability", priceShare: 0.1 }] }, agentBudget),
    ).toThrow(/name/);
    expect(() =>
      mapAgentActions(
        { actions: [{ type: "spawn-subagent", role: "A", budgetShare: 0.1 }] },
        agentBudget,
      ),
    ).toThrow(/role\/objective/);
  });
});

describe("mapReport", () => {
  const RAW = {
    title: "NFT Gaming Market 2026",
    summary: "Key findings.",
    sections: [
      {
        heading: "Market trends",
        body: "BTC at $62k.\n\nMomentum is positive.",
        sourceCapabilityIds: ["cap_1", "cap_1", "cap_ghost"],
      },
    ],
  };

  it("maps a valid report and dedupes citations", () => {
    const report = mapReport(RAW, ["cap_1", "cap_2"]);
    expect(report.title).toBe("NFT Gaming Market 2026");
    expect(report.sections).toHaveLength(1);
    // Duplicate citation collapsed; only known capability ids survive.
    expect(report.sections[0]!.sourceCapabilityIds).toEqual(["cap_1"]);
  });

  it("drops invented citations — only ids of real purchases survive", () => {
    const report = mapReport(RAW, ["cap_2"]); // cap_1 was never purchased
    expect(report.sections[0]!.sourceCapabilityIds).toEqual([]);
  });

  it("rejects malformed reports", () => {
    expect(() => mapReport(null, [])).toThrow(ReasoningError);
    expect(() => mapReport({ summary: "s", sections: [] }, [])).toThrow(
      /title/,
    );
    expect(() => mapReport({ title: "t", sections: [{}] }, [])).toThrow(
      /summary/,
    );
    expect(() => mapReport({ title: "t", summary: "s", sections: [] }, [])).toThrow(
      /non-empty/,
    );
    expect(() =>
      mapReport({ title: "t", summary: "s", sections: [{ heading: "h" }] }, []),
    ).toThrow(/heading\/body/);
  });
});

describe("compactSourceData (fit CoinGecko payloads into the model's context)", () => {
  it("drops bulky non-numeric fields a market report never cites", () => {
    const out = compactSourceData({
      id: "bitcoin",
      market_data: { current_price: { usd: 62572 } },
      description: { en: "x".repeat(5000) },
      image: { thumb: "http://…", large: "http://…" },
      tickers: [{ market: "binance" }],
      links: { homepage: ["http://…"] },
    }) as Record<string, unknown>;
    expect(out).toHaveProperty("id", "bitcoin");
    expect(out).toHaveProperty("market_data");
    expect(out).not.toHaveProperty("description");
    expect(out).not.toHaveProperty("image");
    expect(out).not.toHaveProperty("tickers");
    expect(out).not.toHaveProperty("links");
  });

  it("reduces per-currency number maps to a few quote currencies", () => {
    const priced = {
      usd: 62572,
      eur: 57000,
      btc: 1,
      eth: 18.2,
      jpy: 9_000_000,
      gbp: 49000,
      sats: 1e8,
    };
    const out = compactSourceData({ current_price: priced }) as {
      current_price: Record<string, unknown>;
    };
    expect(Object.keys(out.current_price).sort()).toEqual(["btc", "eth", "usd"]);
  });

  it("downsamples a [timestamp, value] chart series", () => {
    const prices = Array.from({ length: 720 }, (_, i) => [i, i * 10]);
    const out = compactSourceData({ prices }) as { prices: unknown[] };
    expect(out.prices.length).toBe(24);
    // endpoints preserved (first + last real points kept)
    expect(out.prices[0]).toEqual([0, 0]);
    expect(out.prices.at(-1)).toEqual([719, 7190]);
  });

  it("caps long arrays and marks the omission", () => {
    const coins = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` }));
    const out = compactSourceData(coins) as unknown[];
    expect(out.length).toBe(26); // 25 kept + 1 omission marker
    expect(out.at(-1)).toBe("…(+75 more omitted)");
  });
});

describe("StructuredReasoningAdapter (fake LLM — no network)", () => {
  /** Canned StructuredLLM that returns per-schema fixtures and records calls. */
  function fakeLLM(bySchema: Record<string, unknown>): {
    llm: StructuredLLM;
    calls: CompleteArgs[];
  } {
    const calls: CompleteArgs[] = [];
    const llm: StructuredLLM = {
      complete: (args) => {
        calls.push(args);
        return Promise.resolve(bySchema[args.schemaName]);
      },
    };
    return { llm, calls };
  }

  it("planOrg maps the model's reasoned plan onto the port type", async () => {
    const { llm, calls } = fakeLLM({
      org_plan: {
        summary: "Research + write.",
        specialists: [{ role: "Research Agent", objective: "gather", budgetShare: 0.6 }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    const graph = await adapter.planOrg({ goal: "Launch brief", budget: MISSION_BUDGET });

    expect(graph.managerBudget).toBe(MISSION_BUDGET);
    expect(graph.nodes[0]).toEqual({
      id: "research-agent",
      role: "Research Agent",
      objective: "gather",
      budget: "30000000",
      dependsOn: [],
      capabilities: ["reasoning"],
    });
    // The goal + budget are actually handed to the LLM (reasoning is real).
    expect(calls[0]!.schemaName).toBe("org_plan");
    expect(calls[0]!.user).toContain("Launch brief");
    expect(calls[0]!.user).toContain(MISSION_BUDGET);
  });

  it("planAgentActions threads upstream dependency findings into the prompt", async () => {
    const { llm, calls } = fakeLLM({
      agent_actions: { actions: [{ type: "report-done", summary: "ok" }] },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    await adapter.planAgentActions({
      agentRole: "Synthesis Writer",
      objective: "draft the brief",
      budget: budget("20000000"),
      dependencies: [
        {
          role: "Lead Analyst",
          objective: "map the landscape",
          summary: "Gaming tokens lead on 7d momentum.",
        },
      ],
    });

    const prompt = calls[0]!.user;
    // The downstream agent plans having SEEN its dependency's findings.
    expect(prompt).toContain("Upstream findings you can build on");
    expect(prompt).toContain("Lead Analyst");
    expect(prompt).toContain("Gaming tokens lead on 7d momentum.");
  });

  it("planAgentActions maps the model's action list onto the port type", async () => {
    const { llm } = fakeLLM({
      agent_actions: {
        actions: [
          { type: "buy-capability", name: "Trending", dataset: "trending", priceShare: 0.25 },
          { type: "report-done", summary: "ok" },
        ],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm, {
      capabilitiesBaseUrl: "http://seller.test",
    });

    const actions = await adapter.planAgentActions({
      agentRole: "Research Agent",
      objective: "find trends",
      budget: budget("20000000"),
    });

    expect(actions).toEqual([
      {
        type: "buy-capability",
        name: "Trending",
        // Resolved to the chosen dataset's real, allowlisted proxy route.
        endpoint: "http://seller.test/coingecko/search/trending",
        price: "50000", // the seller's flat metered fee
      },
      { type: "report-done", summary: "ok" },
    ]);
  });

  it("hands the overall mission goal to the agent so it buys mission-specific data", async () => {
    const { llm, calls } = fakeLLM({
      agent_actions: { actions: [{ type: "report-done", summary: "ok" }] },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    await adapter.planAgentActions({
      agentRole: "AI Crypto Market Analyst",
      objective: "analyze AI tokens",
      budget: budget("20000000"),
      missionGoal: "Research the 2026 AI x crypto market and draft a launch brief",
    });

    const prompt = calls[0]!.user;
    expect(prompt).toContain("Research the 2026 AI x crypto market");
    expect(prompt).toContain("AI Crypto Market Analyst");
    // It is steered away from generic top markets.
    expect(prompt).toMatch(/not generic top markets/i);
  });

  it("propagates a ReasoningError when the model output is malformed", async () => {
    const { llm } = fakeLLM({ org_plan: { specialists: [] } });
    const adapter = new StructuredReasoningAdapter(llm);
    await expect(
      adapter.planOrg({ goal: "x", budget: MISSION_BUDGET }),
    ).rejects.toThrow(ReasoningError);
  });

  it("synthesizeReport injects the purchased payloads as cited sources", async () => {
    const { llm, calls } = fakeLLM({
      mission_report: {
        title: "Findings",
        summary: "From real data.",
        sections: [
          {
            heading: "Trends",
            body: "BTC momentum is up.",
            sourceCapabilityIds: ["cap_7", "cap_invented"],
          },
        ],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    const report = await adapter.synthesizeReport({
      goal: "Research the NFT gaming market",
      sources: [
        {
          capabilityId: "cap_7",
          name: "CoinGecko market data",
          buyerRole: "Research Agent",
          data: { assets: [{ symbol: "BTC", priceUsd: 62572 }] },
        },
      ],
    });

    // The actual purchased payload — not a description of it — is in the prompt,
    // keyed by the capabilityId the model must cite.
    const call = calls[0]!;
    expect(call.schemaName).toBe("mission_report");
    expect(call.user).toContain("Research the NFT gaming market");
    expect(call.user).toContain("capabilityId=cap_7");
    expect(call.user).toContain('"priceUsd": 62572');
    expect(call.user).toContain('purchasedBy="Research Agent"');

    // Citations validated against the real sources (invented id dropped).
    expect(report.title).toBe("Findings");
    expect(report.sections[0]!.sourceCapabilityIds).toEqual(["cap_7"]);
  });

  it("dedups identical source payloads so duplicates don't crowd the prompt or citations", async () => {
    const { llm, calls } = fakeLLM({
      mission_report: {
        title: "T",
        summary: "s",
        sections: [{ heading: "h", body: "b", sourceCapabilityIds: ["cap_a", "cap_dupe"] }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    // Three agents pulled the SAME cached dataset (byte-identical), plus one distinct.
    const aiMarkets = { coins: [{ id: "bittensor", market_cap: 2_050_951_668 }] };
    const report = await adapter.synthesizeReport({
      goal: "AI x crypto",
      sources: [
        { capabilityId: "cap_a", name: "AI markets", buyerRole: "Analyst", data: aiMarkets },
        { capabilityId: "cap_dupe", name: "AI markets", buyerRole: "Researcher", data: aiMarkets },
        { capabilityId: "cap_b", name: "Trending", buyerRole: "Writer", data: { trending: ["x"] } },
      ],
    });

    const prompt = calls[0]!.user;
    // The duplicate payload appears once, under the FIRST source's id.
    expect(prompt).toContain("capabilityId=cap_a");
    expect(prompt).not.toContain("capabilityId=cap_dupe");
    expect(prompt).toContain("capabilityId=cap_b");
    // A citation to the dropped duplicate id is therefore not a known source.
    expect(report.sections[0]!.sourceCapabilityIds).toEqual(["cap_a"]);
  });

  it("compacts oversized payloads so the report prompt fits the context window", async () => {
    const { llm, calls } = fakeLLM({
      mission_report: {
        title: "Findings",
        summary: "ok",
        sections: [{ heading: "h", body: "b", sourceCapabilityIds: ["cap_big"] }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    // A realistically huge CoinGecko detail payload: long description + a big
    // chart series. Verbatim this would be hundreds of KB.
    await adapter.synthesizeReport({
      goal: "Assess BTC",
      sources: [
        {
          capabilityId: "cap_big",
          name: "BTC detail",
          buyerRole: "Research Agent",
          data: {
            id: "bitcoin",
            description: { en: "lorem ".repeat(20_000) },
            market_data: { current_price: { usd: 62572 } },
            prices: Array.from({ length: 4_000 }, (_, i) => [i, i]),
          },
        },
      ],
    });

    const prompt = calls[0]!.user;
    // The whole prompt comfortably fits Venice's 131k-token window (~4 chars/token).
    expect(prompt.length).toBeLessThan(120_000);
    // The citable number survived; the bulky description did not.
    expect(prompt).toContain('"usd": 62572');
    expect(prompt).not.toContain("lorem lorem");
  });
});
