/**
 * AuthorityOS — event protocol.
 *
 * The orchestrator emits an event on EVERY authority change; the web client
 * subscribes (SSE) and re-renders the live authority graph from these.
 * Events are append-only and replayable — a mission can be reconstructed by
 * folding its event log, which is also how the demo "replay" mode works.
 */

import type {
  Agent,
  Capability,
  Collaboration,
  Delegation,
  Mission,
  MissionReport,
  Transaction,
} from "./domain.js";

export type AuthorityEventType =
  | "mission.created"
  | "mission.updated"
  | "agent.spawned"
  | "agent.updated"
  | "agent.revoked"
  | "delegation.created"
  | "delegation.updated"
  | "delegation.revoked"
  | "collaboration.requested"
  | "collaboration.resolved"
  | "capability.purchasing"
  | "capability.acquired"
  | "capability.failed"
  | "product.listed"
  | "budget.spent"
  | "report.synthesizing"
  | "report.completed"
  | "report.failed"
  | "transaction.updated";

interface BaseEvent<T extends AuthorityEventType, P> {
  /** Monotonic sequence number within a mission; lets clients detect gaps. */
  seq: number;
  type: T;
  missionId: string;
  at: string; // ISO datetime
  payload: P;
}

export type AuthorityEvent =
  | BaseEvent<"mission.created", Mission>
  | BaseEvent<"mission.updated", Mission>
  | BaseEvent<"agent.spawned", Agent>
  | BaseEvent<"agent.updated", Agent>
  | BaseEvent<"agent.revoked", { agentId: string }>
  | BaseEvent<"delegation.created", Delegation>
  | BaseEvent<"delegation.updated", Delegation>
  | BaseEvent<"delegation.revoked", { delegationId: string }>
  /**
   * An agent asked a PEER for help at runtime (a lateral interdependency that
   * was NOT in the Manager's plan). The edge appears in the graph as `requested`.
   */
  | BaseEvent<"collaboration.requested", Collaboration>
  /** The peer request resolved — `fulfilled` (peer paid via x402) or `declined`. */
  | BaseEvent<"collaboration.resolved", Collaboration>
  | BaseEvent<"capability.purchasing", Capability>
  | BaseEvent<"capability.acquired", Capability>
  /** A purchase blocked by the budget-cap guardrail (status: "failed"). */
  | BaseEvent<"capability.failed", Capability>
  /**
   * An agent listed its work product for sale on the x402 marketplace
   * (`payTo` = the agent's own address). The corresponding purchase arrives as
   * a normal `capability.acquired` whose `sellerAgentId` is this agent.
   */
  | BaseEvent<
      "product.listed",
      { agentId: string; name: string; price: string; endpoint: string }
    >
  | BaseEvent<
      "budget.spent",
      { agentId: string; amount: string; reason: string }
    >
  /** The Manager (Venice) started writing the report from the purchased data. */
  | BaseEvent<"report.synthesizing", { agentId: string }>
  | BaseEvent<"report.completed", MissionReport>
  /** Synthesis failed; the mission still completes (the receipts remain). */
  | BaseEvent<"report.failed", { agentId: string; reason: string }>
  | BaseEvent<"transaction.updated", Transaction>;

/** Narrowing helper for client-side reducers. */
export function isEventType<T extends AuthorityEventType>(
  event: AuthorityEvent,
  type: T,
): event is Extract<AuthorityEvent, { type: T }> {
  return event.type === type;
}
