import type {
  Agent,
  Budget,
  Delegation,
  Mission,
  Transaction,
} from "@authorityos/shared";
import { eventBus } from "./eventBus.js";
import { store } from "./store.js";

/**
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ MOCK — scaffolding only.                                                   │
 * │ This scripts a fake authority lifecycle so the live graph has something to │
 * │ render end-to-end on Day 1. NONE of this touches a chain, Venice, x402, or │
 * │ 1Shot. It will be replaced piece by piece:                                 │
 * │   - Day 3  real ERC-7710 delegate/redelegate/revoke (via 1Shot)            │
 * │   - Day 4  real Venice-driven org planning                                 │
 * │   - Day 5  real x402 capability purchases                                  │
 * │ Every Transaction it emits is flagged `mocked: true`.                      │
 * └──────────────────────────────────────────────────────────────────────────┘
 */

const now = () => new Date().toISOString();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function budget(allocated: string, spent = "0"): Budget {
  return {
    allocated,
    spent,
    remaining: (BigInt(allocated) - BigInt(spent)).toString(),
  };
}

let counter = 0;
const id = (prefix: string) => `${prefix}_${Date.now()}_${counter++}`;

export async function runDemoMission(mission: Mission): Promise<void> {
  const state = store.get(mission.id);
  if (!state) return;

  const emitMission = (status: Mission["status"]) => {
    state.mission = { ...state.mission, status, updatedAt: now() };
    eventBus.publish({
      type: "mission.updated",
      missionId: mission.id,
      at: now(),
      payload: state.mission,
    });
  };

  const addAgent = (a: Agent) => {
    state.agents.set(a.id, a);
    eventBus.publish({
      type: "agent.spawned",
      missionId: mission.id,
      at: now(),
      payload: a,
    });
  };

  const addDelegation = (d: Delegation) => {
    state.delegations.set(d.id, d);
    eventBus.publish({
      type: "delegation.created",
      missionId: mission.id,
      at: now(),
      payload: d,
    });
  };

  const mockTx = (kind: Transaction["kind"]): Transaction => {
    const tx: Transaction = {
      id: id("tx"),
      missionId: mission.id,
      kind,
      status: "confirmed",
      hash: null,
      relayerRef: null,
      explorerUrl: null,
      mocked: true,
      createdAt: now(),
      updatedAt: now(),
    };
    state.transactions.set(tx.id, tx);
    eventBus.publish({
      type: "transaction.updated",
      missionId: mission.id,
      at: now(),
      payload: tx,
    });
    return tx;
  };

  // Root account node (the user's Smart Account).
  const root: Agent = {
    id: id("agent"),
    missionId: mission.id,
    kind: "root",
    role: "Smart Account",
    status: "active",
    address: mission.rootAccount,
    parentId: null,
    budget: budget(mission.budget),
    capabilityIds: [],
    createdAt: now(),
    updatedAt: now(),
  };
  addAgent(root);

  await wait(600);
  emitMission("planning");

  // Manager agent designs the institution.
  const manager: Agent = {
    id: id("agent"),
    missionId: mission.id,
    kind: "manager",
    role: "Manager Agent",
    status: "working",
    address: null,
    parentId: root.id,
    budget: budget(mission.budget),
    capabilityIds: [],
    createdAt: now(),
    updatedAt: now(),
  };
  addAgent(manager);
  mockTx("delegation");
  addDelegation({
    id: id("del"),
    missionId: mission.id,
    fromAgentId: root.id,
    toAgentId: manager.id,
    status: "active",
    budgetCap: mission.budget,
    caveats: [
      { type: "budget-cap", description: "Total mission budget", value: mission.budget },
    ],
    creationTxId: null,
    revocationTxId: null,
    createdAt: now(),
    updatedAt: now(),
  });

  await wait(800);
  emitMission("executing");

  // Two specialists.
  const specialists: Array<[string, string]> = [
    ["Research Agent", "30000000"],
    ["Writer Agent", "10000000"],
  ];
  const made: Agent[] = [];
  for (const [role, cap] of specialists) {
    const a: Agent = {
      id: id("agent"),
      missionId: mission.id,
      kind: "specialist",
      role,
      status: "working",
      address: null,
      parentId: manager.id,
      budget: budget(cap),
      capabilityIds: [],
      createdAt: now(),
      updatedAt: now(),
    };
    addAgent(a);
    mockTx("delegation");
    addDelegation({
      id: id("del"),
      missionId: mission.id,
      fromAgentId: manager.id,
      toAgentId: a.id,
      status: "active",
      budgetCap: cap,
      caveats: [{ type: "budget-cap", description: "Specialist budget", value: cap }],
      creationTxId: null,
      revocationTxId: null,
      createdAt: now(),
      updatedAt: now(),
    });
    made.push(a);
    await wait(500);
  }

  emitMission("completed");
}
