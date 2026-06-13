/**
 * ReasoningPort — the Venice-driven "operating system for organizational design".
 *
 * Three responsibilities, mirroring the demo flow:
 *   1. planOrg        — given (goal, budget), design the institution: which
 *                       specialists to create and how to split the budget.
 *   2. planAgentActions — given a single agent's subtask, decide its next moves
 *                       (do work / buy a capability / spawn a sub-agent / done).
 *   3. synthesizeReport — after the purchases complete, write the mission's
 *                       actual artifact: a research report whose claims cite
 *                       the purchased capability payloads as sources.
 *
 * Real adapter (Day 4) calls Venice and validates output against a strict JSON
 * schema. The mock adapter returns a deterministic, demo-friendly plan.
 */

import type { Budget, TokenAmount } from "@authorityos/shared";

export interface SpecialistSpec {
  /** Human label shown in the graph, e.g. "Research Agent". */
  role: string;
  /** What this specialist is responsible for. */
  objective: string;
  /** Budget the manager allocates to this specialist. */
  budget: TokenAmount;
}

export interface OrgPlan {
  /** Manager's reasoning summary (surfaced in the UI later). */
  summary: string;
  /** Budget cap the manager holds (delegated from root). */
  managerBudget: TokenAmount;
  specialists: SpecialistSpec[];
}

export interface PlanOrgInput {
  goal: string;
  budget: TokenAmount;
}

/** A single decision an agent can take while executing its subtask. */
export type AgentAction =
  | {
      type: "buy-capability";
      name: string;
      /** x402-paywalled endpoint to purchase. */
      endpoint: string;
      /** Max price the agent will pay (drawn from its delegated budget). */
      price: TokenAmount;
    }
  | {
      type: "spawn-subagent";
      role: string;
      objective: string;
      /** Budget redelegated to the new sub-agent. */
      budget: TokenAmount;
    }
  | { type: "report-done"; summary: string };

export interface PlanAgentActionsInput {
  agentRole: string;
  objective: string;
  budget: Budget;
  /**
   * The overall mission goal, so the agent buys data SPECIFIC to the mission's
   * theme (e.g. an AI-category market pull for an "AI x crypto" mission) rather
   * than generic top markets. Optional for back-compat with callers/mocks.
   */
  missionGoal?: string;
}

/**
 * One purchased capability payload handed to report synthesis as a source.
 * `capabilityId` is the provenance key: the report's sections cite it, and the
 * client resolves it to the x402 settle tx that bought the data.
 */
export interface ReportSource {
  capabilityId: string;
  /** Capability display name, e.g. "CoinGecko market data". */
  name: string;
  /** Role of the agent that bought it. */
  buyerRole: string;
  /** The actual payload the x402 purchase returned. */
  data: unknown;
}

export interface SynthesizeReportInput {
  goal: string;
  sources: ReportSource[];
}

/** The synthesized report, before the engine stamps mission/author/createdAt. */
export interface SynthesizedReport {
  title: string;
  /** Executive summary / abstract. */
  summary: string;
  sections: Array<{
    heading: string;
    body: string;
    /** Which sources (by capabilityId) back this section's claims. */
    sourceCapabilityIds: string[];
  }>;
}

export interface ReasoningPort {
  /** Manager Agent designs the institution for a mission. */
  planOrg(input: PlanOrgInput): Promise<OrgPlan>;
  /** A specialist decides its next actions, in order. */
  planAgentActions(input: PlanAgentActionsInput): Promise<AgentAction[]>;
  /** The Manager writes the mission's report from the purchased payloads. */
  synthesizeReport(input: SynthesizeReportInput): Promise<SynthesizedReport>;
}
