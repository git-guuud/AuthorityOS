"use client";

import { useEffect, useRef, useState } from "react";
import type {
  Agent,
  AuthorityEvent,
  Capability,
  Delegation,
  Mission,
  Transaction,
} from "@authorityos/shared";
import { ORCHESTRATOR_URL } from "./orchestrator";

/**
 * A transient "money just moved" signal. The graph watches this to pulse the
 * delegation edge feeding the spending agent. Keyed by the event `seq` so each
 * distinct spend re-triggers the animation even if the agent/amount repeats.
 */
export interface SpendPulse {
  seq: number;
  agentId: string;
  amount: string;
  reason: string;
}

export interface AuthorityGraphState {
  mission: Mission | null;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  /** Capabilities acquired via x402, keyed by id (resolved by node panels). */
  capabilities: Map<string, Capability>;
  /** Relayed transactions, keyed by id (resolved by edge/node panels). */
  transactions: Map<string, Transaction>;
  /** Latest budget spend, drives the edge spend-pulse; null until first spend. */
  lastSpend: SpendPulse | null;
  connected: boolean;
}

const empty = (): AuthorityGraphState => ({
  mission: null,
  agents: new Map(),
  delegations: new Map(),
  capabilities: new Map(),
  transactions: new Map(),
  lastSpend: null,
  connected: false,
});

/**
 * Folds the orchestrator's SSE event stream into live authority-graph state.
 * The reducer is intentionally total over the event union so new event types
 * surface as type errors here (the one place the graph is reconstructed).
 */
function reduce(
  state: AuthorityGraphState,
  event: AuthorityEvent,
): AuthorityGraphState {
  switch (event.type) {
    case "mission.created":
    case "mission.updated":
      return { ...state, mission: event.payload };
    case "agent.spawned":
    case "agent.updated": {
      const agents = new Map(state.agents);
      agents.set(event.payload.id, event.payload);
      return { ...state, agents };
    }
    case "agent.revoked": {
      const agents = new Map(state.agents);
      const a = agents.get(event.payload.agentId);
      if (a) agents.set(a.id, { ...a, status: "revoked" });
      return { ...state, agents };
    }
    case "delegation.created":
    case "delegation.updated": {
      const delegations = new Map(state.delegations);
      delegations.set(event.payload.id, event.payload);
      return { ...state, delegations };
    }
    case "delegation.revoked": {
      const delegations = new Map(state.delegations);
      const d = delegations.get(event.payload.delegationId);
      if (d) delegations.set(d.id, { ...d, status: "revoked" });
      return { ...state, delegations };
    }
    case "capability.purchasing":
    case "capability.acquired": {
      const capabilities = new Map(state.capabilities);
      capabilities.set(event.payload.id, event.payload);
      return { ...state, capabilities };
    }
    case "budget.spent":
      return {
        ...state,
        lastSpend: {
          seq: event.seq,
          agentId: event.payload.agentId,
          amount: event.payload.amount,
          reason: event.payload.reason,
        },
      };
    case "transaction.updated": {
      const transactions = new Map(state.transactions);
      transactions.set(event.payload.id, event.payload);
      return { ...state, transactions };
    }
    default: {
      // Exhaustiveness guard.
      const _never: never = event;
      return state;
    }
  }
}

export function useAuthorityGraph(missionId?: string): AuthorityGraphState {
  const [state, setState] = useState<AuthorityGraphState>(empty);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    const url = new URL(`${ORCHESTRATOR_URL}/events`);
    if (missionId) url.searchParams.set("missionId", missionId);
    const es = new EventSource(url.toString());

    es.onopen = () =>
      setState((s) => ({ ...s, connected: true }));
    es.onerror = () => setState((s) => ({ ...s, connected: false }));

    const onMessage = (e: MessageEvent) => {
      try {
        const event = JSON.parse(e.data) as AuthorityEvent;
        setState((s) => reduce(s, event));
      } catch {
        // ignore malformed frame
      }
    };

    // The orchestrator sends named SSE events; listen across the union.
    const types: AuthorityEvent["type"][] = [
      "mission.created",
      "mission.updated",
      "agent.spawned",
      "agent.updated",
      "agent.revoked",
      "delegation.created",
      "delegation.updated",
      "delegation.revoked",
      "capability.purchasing",
      "capability.acquired",
      "budget.spent",
      "transaction.updated",
    ];
    for (const t of types) es.addEventListener(t, onMessage);

    return () => {
      for (const t of types) es.removeEventListener(t, onMessage);
      es.close();
    };
  }, [missionId]);

  return state;
}

/** Reset helper used when starting a fresh mission. */
export { empty as emptyAuthorityGraphState, reduce as reduceAuthorityEvent };
