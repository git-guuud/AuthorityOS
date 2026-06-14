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
 *   3. composeDeliverable — applied recursively: each agent composes its own
 *                       deliverable (open-ended blocks) from what it bought + the
 *                       deliverables it received; the Manager's top-level call is
 *                       the mission's final artifact (report, comic, …).
 *
 * Real adapter (Day 4) calls Venice and validates output against a strict JSON
 * schema. The mock adapter returns a deterministic, demo-friendly plan.
 */

import type {
  Budget,
  Deliverable,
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
  | {
      /**
       * Ask a PEER agent (one that already exists in the mission) for help —
       * a lateral interdependency formed at RUNTIME, not in the Manager's plan.
       * The peer re-engages to produce the ask and is paid via a real inter-agent
       * x402 settle from this agent's delegated budget. The peer's deliverable is
       * threaded back as additional context for this agent's own composition.
       */
      type: "request-from-peer";
      /** The `role` of an existing peer to call on (matched against live agents). */
      peerRole: string;
      /** What to ask the peer to produce. */
      ask: string;
    }
  | { type: "report-done"; summary: string };

/**
 * The output of one upstream dependency, threaded to a node as context when it
 * runs. This is what makes the DAG real *and* collaborative: a downstream agent
 * (e.g. a Writer) decides its actions having SEEN the full {@link Deliverable}
 * its `dependsOn` agents (e.g. a Researcher) produced — not just a one-line
 * summary — so it can build directly on their work.
 */
export interface DependencyOutput {
  /** The upstream node's role, e.g. "Lead Analyst". */
  role: string;
  /** What the upstream node was responsible for. */
  objective: string;
  /** The deliverable it produced, so this node can build on it. */
  deliverable: Deliverable;
}

/**
 * A peer this agent could call on at runtime via `request-from-peer` — an agent
 * already at work in the mission (a sibling, an upstream node, or a runtime-grown
 * sub-agent). The brain picks one by `role` when it decides it needs help that
 * isn't in its own plan.
 */
export interface PeerSummary {
  /** The peer's role — the handle a `request-from-peer` action names. */
  role: string;
  /** One line on what the peer is responsible for / has produced so far. */
  summary: string;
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
  /**
   * Peers already at work in the mission that this agent may call on via
   * `request-from-peer` (a runtime interdependency, not in the plan). Empty when
   * there is no one to ask yet.
   */
  peers?: PeerSummary[];
}

/**
 * One purchased capability payload handed to composition as a source.
 * `capabilityId` is the provenance key: a `Deliverable` block cites it, and the
 * client resolves it to the x402 settle tx that bought the data (or generated
 * the image).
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

/** A sub-agent / dependency deliverable handed to a composing agent as input. */
export interface DeliverableInput {
  /** Role of the agent that produced it, e.g. "Research Agent". */
  fromRole: string;
  /** What that agent was responsible for. */
  objective: string;
  deliverable: Deliverable;
}

/**
 * Input to {@link ReasoningPort.composeDeliverable}. Applied recursively: a
 * specialist composes its own deliverable from what IT bought (`sources`) plus
 * the deliverables it received (`inputs`); the Manager composes the FINAL
 * artifact the same way, with its specialists' deliverables as `inputs`.
 */
export interface ComposeDeliverableInput {
  /** The overall mission goal — decides the artifact's shape (report, comic, …). */
  goal: string;
  /** The composing agent's role (e.g. "Manager", "Illustrator"). */
  role: string;
  /** What this agent was asked to deliver. */
  objective: string;
  /** Capabilities this agent purchased (provenance + raw data to draw on). */
  sources: ReportSource[];
  /** Deliverables from this agent's sub-agents / upstream dependencies. */
  inputs: DeliverableInput[];
}

export interface ReasoningPort {
  /** Manager Agent designs the institution for a mission, as a reasoned graph. */
  planOrg(input: PlanOrgInput): Promise<OrgGraph>;
  /** A specialist decides its next actions, in order. */
  planAgentActions(input: PlanAgentActionsInput): Promise<AgentAction[]>;
  /**
   * Compose an agent's deliverable from its purchased sources + received
   * deliverables. The Manager's top-level call produces the mission's final
   * artifact (a report, a comic, …) — its shape follows the goal, not a template.
   */
  composeDeliverable(input: ComposeDeliverableInput): Promise<Deliverable>;
}
