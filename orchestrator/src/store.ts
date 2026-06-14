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

export type { MissionSnapshot };

/**
 * In-memory mission state. The authority graph for a mission is reconstructable
 * from this store; the event log (eventBus) drives the live UI. Keeping both
 * lets the UI render incrementally while new clients can fetch a snapshot.
 *
 * Single-process, non-durable — intentional for the demo. See TODO.md Day 2 for
 * the persistence decision.
 */
export interface MissionState {
  mission: Mission;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  /** Runtime peer-to-peer collaboration edges (lateral, not authority). */
  collaborations: Map<string, Collaboration>;
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
  /**
   * The actual payload each x402 purchase returned, keyed by capability id.
   * Engine-internal working data for the report synthesis step (the payloads
   * are injected into the synthesis prompt as sources) — deliberately NOT part
   * of the snapshot; what ships to clients is the report that cites them.
   */
  capabilityData: Map<string, unknown>;
  /** The synthesized mission report (the artifact), once synthesis completes. */
  report: MissionReport | null;
  /**
   * Append-only, ordered log of every authority event emitted for this mission.
   * The current-state maps above are the *fold* of this log; the log itself is
   * what the timeline view replays — it survives dissolution (when the graph
   * empties) and lets a reloaded client rebuild the full history. Served by
   * `GET /missions/:id/events`.
   */
  events: AuthorityEvent[];
}

export class Store {
  private missions = new Map<string, MissionState>();

  create(mission: Mission): MissionState {
    const state: MissionState = {
      mission,
      agents: new Map(),
      delegations: new Map(),
      collaborations: new Map(),
      capabilities: new Map(),
      transactions: new Map(),
      capabilityData: new Map(),
      report: null,
      events: [],
    };
    this.missions.set(mission.id, state);
    return state;
  }

  /**
   * Append an emitted event to its mission's ordered log. Called once per
   * published event (wired in index.ts via an eventBus subscription). Events for
   * an unknown mission are ignored — `mission.created` always follows
   * `store.create`, so the slot exists by the time any event lands.
   */
  appendEvent(event: AuthorityEvent): void {
    this.missions.get(event.missionId)?.events.push(event);
  }

  /** The ordered event log for a mission, or undefined if unknown. */
  events(missionId: string): AuthorityEvent[] | undefined {
    const s = this.missions.get(missionId);
    return s ? [...s.events] : undefined;
  }

  get(missionId: string): MissionState | undefined {
    return this.missions.get(missionId);
  }

  list(): Mission[] {
    return [...this.missions.values()].map((s) => s.mission);
  }

  snapshot(missionId: string): MissionSnapshot | undefined {
    const s = this.missions.get(missionId);
    if (!s) return undefined;
    return {
      mission: s.mission,
      agents: [...s.agents.values()],
      delegations: [...s.delegations.values()],
      collaborations: [...s.collaborations.values()],
      capabilities: [...s.capabilities.values()],
      transactions: [...s.transactions.values()],
      report: s.report,
    };
  }

  /** Patch a recorded transaction in place; returns the updated tx, or undefined. */
  updateTransaction(
    missionId: string,
    txId: string,
    patch: Partial<Transaction>,
  ): Transaction | undefined {
    const s = this.missions.get(missionId);
    const tx = s?.transactions.get(txId);
    if (!s || !tx) return undefined;
    const updated: Transaction = {
      ...tx,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    s.transactions.set(txId, updated);
    return updated;
  }
}

export const store = new Store();
