/**
 * ReasoningPort — the Venice-driven "operating system for organizational design".
 *
 * Three responsibilities, mirroring the demo flow:
 *   1. planOrg        — given (goal, budget), design the institution as an
 *                       arbitrary org GRAPH: nodes (specialists) with data
 *                       dependencies, bounded data-driven growth, and review
 *                       gates. The engine executes whatever graph it returns.
 *   2. planAgentActions — given a single agent's subtask, decide its next moves
 *                       (do work / buy a capability / spawn a sub-agent / done).
 *   3. synthesizeReport — after the purchases complete, write the mission's
 *                       actual artifact: a research report whose claims cite
 *                       the purchased capability payloads as sources.
 *
 * Real adapter (Day 4) calls Venice and validates output against a strict JSON
 * schema. The mock adapter returns a deterministic, demo-friendly plan.
 */

import type {
  Budget,
  OrgCapability,
  OrgGraph,
  TokenAmount,
} from "@authorityos/shared";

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

/**
 * The output of one upstream dependency, threaded to a node as context when it
 * runs. This is what makes the DAG real: a downstream agent decides its actions
 * having SEEN what its `dependsOn` agents produced (their findings + the data
 * they bought), rather than planning blind.
 */
export interface DependencyOutput {
  /** The upstream node's role, e.g. "Lead Analyst". */
  role: string;
  /** What the upstream node was responsible for. */
  objective: string;
  /** Its closing findings/summary. */
  summary: string;
  /** The (compacted) payload it produced/bought, so this node can build on it. */
  data?: unknown;
}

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
  /**
   * The capabilities this node's OrgNode declared it may buy via x402 — the
   * allowed set for this agent. Advisory context for the brain.
   */
  capabilities?: OrgCapability[];
  /**
   * Outputs of this node's upstream dependencies (its `dependsOn`), so the agent
   * plans with that context in hand. Empty for a node with no dependencies.
   */
  dependencies?: DependencyOutput[];
}

/**
 * One purchased capability payload handed to report synthesis as a source.
 * `capabilityId` is the provenance key: the report's sections cite it, and the
 * client resolves it to the x402 settle tx that bought the data.
 */
export interface ReportSource {
  capabilityId: string;
  /** Capability display name, e.g. "Venice web search — market landscape". */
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
  /** Manager Agent designs the institution for a mission, as a reasoned graph. */
  planOrg(input: PlanOrgInput): Promise<OrgGraph>;
  /** A specialist decides its next actions, in order. */
  planAgentActions(input: PlanAgentActionsInput): Promise<AgentAction[]>;
  /** The Manager writes the mission's report from the purchased payloads. */
  synthesizeReport(input: SynthesizeReportInput): Promise<SynthesizedReport>;
}
