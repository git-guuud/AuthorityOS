import type {
  Agent,
  Capability,
  Delegation,
  Mission,
  Transaction,
} from "@authorityos/shared";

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
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
}

export interface MissionSnapshot {
  mission: Mission;
  agents: Agent[];
  delegations: Delegation[];
  capabilities: Capability[];
  transactions: Transaction[];
}

export class Store {
  private missions = new Map<string, MissionState>();

  create(mission: Mission): MissionState {
    const state: MissionState = {
      mission,
      agents: new Map(),
      delegations: new Map(),
      capabilities: new Map(),
      transactions: new Map(),
    };
    this.missions.set(mission.id, state);
    return state;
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
      capabilities: [...s.capabilities.values()],
      transactions: [...s.transactions.values()],
    };
  }
}

export const store = new Store();
