/**
 * MOCK ReasoningPort — stands in for Venice until Day 4.
 *
 * Returns a deterministic, demo-friendly org plan and per-agent action lists.
 * Budgets are computed as fractions of the input so the plan scales with
 * whatever budget the mission was granted. NO Venice call happens here.
 *
 * The *reasoning* is canned, but the capability `endpoint` it emits is REAL: it
 * resolves to the running x402 CoinGecko proxy via {@link coingeckoEndpoint}, so
 * even the deterministic demo path drives a genuine 402 → pay → settle round-trip.
 */

import type {
  AgentAction,
  OrgPlan,
  PlanAgentActionsInput,
  PlanOrgInput,
  ReasoningPort,
  SynthesizeReportInput,
  SynthesizedReport,
} from "../../ports/index.js";
import {
  coingeckoCallPrice,
  coingeckoEndpoint,
  defaultCapabilitiesBaseUrl,
} from "../reasoning/core.js";

/** Percentage of a bigint-string amount, floored. */
function pct(amount: string, percent: bigint): string {
  return ((BigInt(amount) * percent) / 100n).toString();
}

export class MockReasoningAdapter implements ReasoningPort {
  /** Real x402 seller base URL handed into the capability endpoints we emit. */
  constructor(
    private readonly capabilitiesBaseUrl: string = defaultCapabilitiesBaseUrl(),
  ) {}

  async planOrg({ goal, budget }: PlanOrgInput): Promise<OrgPlan> {
    return {
      summary: `[MOCK] Org plan for "${goal}": delegate to a Research Agent (gather market data) and a Writer Agent (draft the brief).`,
      managerBudget: budget, // manager holds the full mission cap, sub-allocates below
      specialists: [
        {
          role: "Research Agent",
          objective: "Gather 2026 NFT gaming market data and trends.",
          budget: pct(budget, 60n),
        },
        {
          role: "Writer Agent",
          objective: "Draft the launch brief from research findings.",
          budget: pct(budget, 20n),
        },
      ],
    };
  }

  async planAgentActions({
    agentRole,
    budget,
  }: PlanAgentActionsInput): Promise<AgentAction[]> {
    // The Research Agent drives the interesting path: hits a capability gap,
    // buys premium data via x402, then spawns a Trend Specialist (redelegation).
    if (agentRole === "Research Agent") {
      return [
        {
          type: "buy-capability",
          name: "CoinGecko — top gaming tokens",
          // The buyer pulls the live "gaming" category through the x402 CoinGecko proxy.
          endpoint: coingeckoEndpoint(this.capabilitiesBaseUrl, "coins-markets", {
            category: "gaming",
          }),
          // The seller's flat per-call fee — the metered proxy charges the same
          // regardless of dataset (bounded on-chain by the budget cap).
          price: coingeckoCallPrice(),
        },
        {
          type: "spawn-subagent",
          role: "Trend Specialist",
          objective: "Deep-dive emerging 2026 NFT gaming trends.",
          budget: pct(budget.allocated, 30n),
        },
        { type: "report-done", summary: "[MOCK] Research complete." },
      ];
    }

    // Everyone else just does their work and reports done (terminates spawning).
    return [{ type: "report-done", summary: `[MOCK] ${agentRole} complete.` }];
  }

  /**
   * Deterministic synthesized report: one section per purchased source, each
   * citing exactly the capability it was built from — so the engine's report
   * flow (events, snapshot, provenance) is exercised without an LLM.
   */
  async synthesizeReport({
    goal,
    sources,
  }: SynthesizeReportInput): Promise<SynthesizedReport> {
    return {
      title: `[MOCK] Research Report: ${goal}`,
      summary: `[MOCK] Findings synthesized from ${sources.length} purchased data source(s).`,
      sections: sources.map((s) => ({
        heading: `[MOCK] Findings from ${s.name}`,
        body:
          `[MOCK] Analysis written from the "${s.name}" payload purchased by the ` +
          `${s.buyerRole} via x402.`,
        sourceCapabilityIds: [s.capabilityId],
      })),
    };
  }
}
