"use client";

import { useEffect, useState } from "react";
import type {
  Agent,
  AuthorityEvent,
  Capability,
  Collaboration,
  Delegation,
  Mission,
  MissionReport,
  MissionSnapshot,
  Transaction,
} from "@authorityos/shared";
import { fetchMissionSnapshot, ORCHESTRATOR_URL } from "./orchestrator";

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

/**
 * A transient "a purchase was just refused" signal — the rogue beat's red
 * flash. The graph pulses the delegation edge feeding the blocked agent and
 * labels it with the refusal mechanism. Keyed by `seq` like {@link SpendPulse}.
 */
export interface FailurePulse {
  seq: number;
  agentId: string;
  capabilityId: string;
  /** Why it was refused (mirrors CapabilityFailure.code); null if unknown. */
  code: "budget-cap-exceeded" | "authority-revoked" | null;
}

/**
 * A transient "an agent just paid a peer agent" signal — an INTER-AGENT x402
 * settle (a work product bought on the marketplace). The graph pulses the org
 * edge between buyer and seller green: money flowing along the org chart.
 * Keyed by `seq` like {@link SpendPulse}.
 */
export interface TradePulse {
  seq: number;
  buyerAgentId: string;
  sellerAgentId: string;
  amount: string;
  capabilityName: string;
}

export interface AuthorityGraphState {
  mission: Mission | null;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  /** Runtime peer-to-peer collaboration edges (lateral), keyed by id. */
  collaborations: Map<string, Collaboration>;
  /** Capabilities acquired via x402, keyed by id (resolved by node panels). */
  capabilities: Map<string, Capability>;
  /** Relayed transactions, keyed by id (resolved by edge/node panels). */
  transactions: Map<string, Transaction>;
  /** Latest budget spend, drives the edge spend-pulse; null until first spend. */
  lastSpend: SpendPulse | null;
  /** Latest refused purchase, drives the red edge flash; null until one fails. */
  lastFailure: FailurePulse | null;
  /** Latest inter-agent settle, drives the green money-along-the-edge pulse. */
  lastTrade: TradePulse | null;
  /** The mission's synthesized research report (the artifact), once completed. */
  report: MissionReport | null;
  /** Report synthesis lifecycle: idle until the Manager starts writing. */
  reportStatus: "idle" | "synthesizing" | "completed" | "failed";
  connected: boolean;
}

const empty = (): AuthorityGraphState => ({
  mission: null,
  agents: new Map(),
  delegations: new Map(),
  collaborations: new Map(),
  capabilities: new Map(),
  transactions: new Map(),
  lastSpend: null,
  lastFailure: null,
  lastTrade: null,
  report: null,
  reportStatus: "idle",
  connected: false,
});

/**
 * Builds graph state from a `GET /missions/:id` snapshot — the base a client
 * folds the live SSE stream on top of. `lastSpend` stays null (spend pulses are
 * transient and only fire from the live stream); `connected` defaults to false
 * and is supplied by the live socket once it's open.
 */
function seedFromSnapshot(snap: MissionSnapshot): AuthorityGraphState {
  return {
    mission: snap.mission,
    agents: new Map(snap.agents.map((a) => [a.id, a])),
    delegations: new Map(snap.delegations.map((d) => [d.id, d])),
    collaborations: new Map((snap.collaborations ?? []).map((c) => [c.id, c])),
    capabilities: new Map(snap.capabilities.map((c) => [c.id, c])),
    transactions: new Map(snap.transactions.map((t) => [t.id, t])),
    lastSpend: null,
    lastFailure: null,
    lastTrade: null,
    report: snap.report ?? null,
    reportStatus: snap.report ? "completed" : "idle",
    connected: false,
  };
}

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
    // A runtime peer request — the lateral interdependency edge. `requested`
    // draws it; `resolved` (fulfilled/declined) recolors it. Keyed by id, so the
    // resolution overwrites the request in place.
    case "collaboration.requested":
    case "collaboration.resolved": {
      const collaborations = new Map(state.collaborations);
      collaborations.set(event.payload.id, event.payload);
      return { ...state, collaborations };
    }
    case "capability.purchasing": {
      const capabilities = new Map(state.capabilities);
      capabilities.set(event.payload.id, event.payload);
      return { ...state, capabilities };
    }
    case "capability.acquired": {
      const capabilities = new Map(state.capabilities);
      capabilities.set(event.payload.id, event.payload);
      // A non-null seller marks an inter-agent settle (a peer's work product) —
      // pulse the org edge between buyer and seller green.
      const lastTrade = event.payload.sellerAgentId
        ? {
            seq: event.seq,
            buyerAgentId: event.payload.ownerAgentId,
            sellerAgentId: event.payload.sellerAgentId,
            amount: event.payload.price,
            capabilityName: event.payload.name,
          }
        : state.lastTrade;
      return { ...state, capabilities, lastTrade };
    }
    // The listing itself changes no graph state (the purchase that follows
    // does); the timeline renders it as its own beat.
    case "product.listed":
      return state;
    case "capability.failed": {
      const capabilities = new Map(state.capabilities);
      capabilities.set(event.payload.id, event.payload);
      return {
        ...state,
        capabilities,
        // A refused purchase is the rogue beat's moment — flash the edge red.
        lastFailure: {
          seq: event.seq,
          agentId: event.payload.ownerAgentId,
          capabilityId: event.payload.id,
          code: event.payload.failure?.code ?? null,
        },
      };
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
    case "report.synthesizing":
      return { ...state, reportStatus: "synthesizing" };
    case "report.completed":
      return { ...state, report: event.payload, reportStatus: "completed" };
    case "report.failed":
      return { ...state, reportStatus: "failed" };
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

/**
 * Live authority-graph state for a single mission.
 *
 * Scoping & snapshot-on-load: the stream is filtered to `missionId` (so a
 * second mission never bleeds into this graph), and on (re)connect the graph is
 * seeded from `GET /missions/:id` before any live event is applied — so a fresh
 * client or a page reload mid-mission rebuilds from the snapshot and keeps
 * updating live. Changing `missionId` resets the graph cleanly.
 *
 * Ordering is race-free: we open the socket first and buffer frames, fetch the
 * snapshot, then seed and drain the buffer on top. Any event published between
 * the snapshot being taken and the socket opening is in the buffer, so nothing
 * is lost or double-applied (the reducer is keyed by id — last write wins).
 */
export function useAuthorityGraph(missionId?: string): AuthorityGraphState {
  const [state, setState] = useState<AuthorityGraphState>(empty);

  useEffect(() => {
    // Reset whenever the selected mission changes (or clears).
    setState(empty);
    if (!missionId) return;

    let cancelled = false;
    let seeded = false;
    const buffer: AuthorityEvent[] = [];

    const url = new URL(`${ORCHESTRATOR_URL}/events`);
    url.searchParams.set("missionId", missionId);
    const es = new EventSource(url.toString());

    es.onopen = () => setState((s) => ({ ...s, connected: true }));
    es.onerror = () => setState((s) => ({ ...s, connected: false }));

    const onMessage = (e: MessageEvent) => {
      try {
        const event = JSON.parse(e.data) as AuthorityEvent;
        // Until the snapshot seeds the base, hold live frames so they apply
        // *after* it — never before.
        if (!seeded) {
          buffer.push(event);
          return;
        }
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
      "collaboration.requested",
      "collaboration.resolved",
      "capability.purchasing",
      "capability.acquired",
      "capability.failed",
      "product.listed",
      "budget.spent",
      "report.synthesizing",
      "report.completed",
      "report.failed",
      "transaction.updated",
    ];
    for (const t of types) es.addEventListener(t, onMessage);

    // Seed from the snapshot, then fold the buffered (and all subsequent) live
    // frames on top. A missing snapshot (404 / not-yet-stored) is fine — we
    // just start from the live stream.
    fetchMissionSnapshot(missionId)
      .then((snap) => snap)
      .catch(() => null)
      .then((snap) => {
        if (cancelled) return;
        setState((s) => {
          let next = snap ? seedFromSnapshot(snap) : empty();
          next.connected = s.connected;
          for (const event of buffer) next = reduce(next, event);
          return next;
        });
        buffer.length = 0;
        seeded = true;
      });

    return () => {
      cancelled = true;
      for (const t of types) es.removeEventListener(t, onMessage);
      es.close();
    };
  }, [missionId]);

  return state;
}

/** Reset helper used when starting a fresh mission. */
export {
  empty as emptyAuthorityGraphState,
  reduce as reduceAuthorityEvent,
  seedFromSnapshot as seedAuthorityGraphFromSnapshot,
};
