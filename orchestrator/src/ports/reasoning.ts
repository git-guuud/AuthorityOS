/**
 * ReasoningPort — the Venice-driven "operating system for organizational design".
 *
 * Two responsibilities, mirroring the demo flow:
 *   1. planOrg        — given (goal, budget), design the institution: which
 *                       specialists to create and how to split the budget.
 *   2. planAgentActions — given a single agent's subtask, decide its next moves
 *                       (do work / buy a capability / spawn a sub-agent / done).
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
}

export interface ReasoningPort {
  /** Manager Agent designs the institution for a mission. */
  planOrg(input: PlanOrgInput): Promise<OrgPlan>;
  /** A specialist decides its next actions, in order. */
  planAgentActions(input: PlanAgentActionsInput): Promise<AgentAction[]>;
}
