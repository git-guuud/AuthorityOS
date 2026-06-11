import { describe, expect, it } from "vitest";
import type { Budget } from "@authorityos/shared";
import {
  ReasoningError,
  StructuredReasoningAdapter,
  mapAgentActions,
  mapOrgPlan,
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

describe("mapOrgPlan", () => {
  it("computes specialist budgets from shares; manager holds the full cap", () => {
    const plan = mapOrgPlan(
      {
        summary: "Two specialists.",
        specialists: [
          { role: "Research Agent", objective: "gather data", budgetShare: 0.6 },
          { role: "Writer Agent", objective: "draft brief", budgetShare: 0.2 },
        ],
      },
      MISSION_BUDGET,
    );

    expect(plan.summary).toBe("Two specialists.");
    expect(plan.managerBudget).toBe(MISSION_BUDGET);
    expect(plan.specialists.map((s) => [s.role, s.budget])).toEqual([
      ["Research Agent", "30000000"], // 60%
      ["Writer Agent", "10000000"], //   20%
    ]);
  });

  it("normalizes shares that sum past 1 so the manager never over-delegates", () => {
    const plan = mapOrgPlan(
      {
        summary: "Greedy shares.",
        specialists: [
          { role: "A", objective: "x", budgetShare: 0.8 },
          { role: "B", objective: "y", budgetShare: 0.8 }, // total 1.6 → scale 0.625
        ],
      },
      MISSION_BUDGET,
    );

    const total = plan.specialists.reduce((s, x) => s + BigInt(x.budget), 0n);
    expect(total).toBeLessThanOrEqual(BigInt(MISSION_BUDGET));
    // Each gets 0.8/1.6 = 50% → 25_000_000.
    expect(plan.specialists.map((s) => s.budget)).toEqual(["25000000", "25000000"]);
  });

  it("clamps out-of-range and non-numeric shares to [0, 1]", () => {
    const plan = mapOrgPlan(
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
    expect(plan.specialists.map((s) => s.budget)).toEqual(["0", "50000000"]);
  });

  it("rejects malformed plans", () => {
    expect(() => mapOrgPlan(null, MISSION_BUDGET)).toThrow(ReasoningError);
    expect(() => mapOrgPlan({ specialists: [] }, MISSION_BUDGET)).toThrow(/summary/);
    expect(() =>
      mapOrgPlan({ summary: "ok", specialists: [] }, MISSION_BUDGET),
    ).toThrow(/non-empty/);
    expect(() =>
      mapOrgPlan(
        { summary: "ok", specialists: [{ role: "A", budgetShare: 0.5 }] },
        MISSION_BUDGET,
      ),
    ).toThrow(/role\/objective/);
  });
});

describe("mapAgentActions", () => {
  const agentBudget = budget("20000000"); // 20 USDC
  const SELLER = "http://seller.test"; // injected so endpoints are deterministic

  it("computes price/sub-budget from shares and points the endpoint at the real CoinGecko proxy", () => {
    const actions = mapAgentActions(
      {
        actions: [
          { type: "buy-capability", name: "Top markets", dataset: "coins-markets", priceShare: 0.15 },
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
        price: "3000000", // 15% of 20 USDC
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

    const plan = await adapter.planOrg({ goal: "Launch brief", budget: MISSION_BUDGET });

    expect(plan.managerBudget).toBe(MISSION_BUDGET);
    expect(plan.specialists[0]).toEqual({
      role: "Research Agent",
      objective: "gather",
      budget: "30000000",
    });
    // The goal + budget are actually handed to the LLM (reasoning is real).
    expect(calls[0]!.schemaName).toBe("org_plan");
    expect(calls[0]!.user).toContain("Launch brief");
    expect(calls[0]!.user).toContain(MISSION_BUDGET);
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
        price: "5000000", // 25% of 20 USDC
      },
      { type: "report-done", summary: "ok" },
    ]);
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
});
