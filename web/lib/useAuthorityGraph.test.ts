import { describe, expect, it } from "vitest";
import type {
  Agent,
  AuthorityEvent,
  Capability,
  Collaboration,
  Delegation,
  Mission,
  MissionSnapshot,
  Transaction,
} from "@authorityos/shared";
import {
  emptyAuthorityGraphState,
  reduceAuthorityEvent as reduce,
  seedAuthorityGraphFromSnapshot as seed,
} from "./useAuthorityGraph";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const MISSION_ID = "m1";
const AT = "2026-06-08T00:00:00.000Z";

/**
 * Build a typed event, correlating `type` and `payload` exactly like the
 * engine's own `publish` helper — so a wrong payload for a type is a compile
 * error here, not a silent test.
 */
function event<T extends AuthorityEvent["type"]>(
  type: T,
  payload: Extract<AuthorityEvent, { type: T }>["payload"],
  seq: number,
): AuthorityEvent {
  return { seq, type, missionId: MISSION_ID, at: AT, payload } as AuthorityEvent;
}

function mission(p: Partial<Mission> = {}): Mission {
  return {
    id: MISSION_ID,
    goal: "test goal",
    budget: "50000000",
    status: "planning",
    rootAccount: "0x1111111111111111111111111111111111111111",
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function agent(p: Partial<Agent> & Pick<Agent, "id">): Agent {
  return {
    missionId: MISSION_ID,
    kind: "specialist",
    role: "Test Agent",
    status: "working",
    address: "0xabc",
    parentId: null,
    budget: { allocated: "1000000", spent: "0", remaining: "1000000" },
    capabilityIds: [],
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function delegation(p: Partial<Delegation> & Pick<Delegation, "id">): Delegation {
  return {
    missionId: MISSION_ID,
    fromAgentId: "a0",
    toAgentId: "a1",
    status: "active",
    budgetCap: "1000000",
    caveats: [],
    delegationRef: null,
    creationTxId: "tx1",
    revocationTxId: null,
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function capability(p: Partial<Capability> & Pick<Capability, "id">): Capability {
  return {
    missionId: MISSION_ID,
    ownerAgentId: "a1",
    name: "CoinGecko market data",
    endpoint: "https://x402.mock/coingecko/coins/markets",
    sellerAgentId: null,
    price: "4500000",
    status: "purchasing",
    failure: null,
    paymentTxId: null,
    createdAt: AT,
    ...p,
  };
}

function transaction(p: Partial<Transaction> & Pick<Transaction, "id">): Transaction {
  return {
    missionId: MISSION_ID,
    kind: "delegation",
    status: "confirmed",
    hash: null,
    explorerUrl: null,
    mocked: true,
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function snapshot(p: Partial<MissionSnapshot> = {}): MissionSnapshot {
  return {
    mission: mission(),
    agents: [],
    delegations: [],
    collaborations: [],
    capabilities: [],
    transactions: [],
    report: null,
    ...p,
  };
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("reduceAuthorityEvent", () => {
  describe("mission", () => {
    it("sets the mission on created and replaces it on updated", () => {
      let s = reduce(emptyAuthorityGraphState(), event("mission.created", mission(), 1));
      expect(s.mission?.status).toBe("planning");

      s = reduce(s, event("mission.updated", mission({ status: "executing" }), 2));
      expect(s.mission?.status).toBe("executing");
    });
  });

  describe("agents", () => {
    it("adds spawned agents and replaces them on update", () => {
      let s = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      expect(s.agents.get("a1")?.status).toBe("working");

      s = reduce(s, event("agent.updated", agent({ id: "a1", status: "idle" }), 2));
      expect(s.agents.size).toBe(1);
      expect(s.agents.get("a1")?.status).toBe("idle");
    });

    it("marks an agent revoked", () => {
      let s = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      s = reduce(s, event("agent.revoked", { agentId: "a1" }, 2));
      expect(s.agents.get("a1")?.status).toBe("revoked");
    });

    it("ignores a revoke for an unknown agent (no throw, no phantom entry)", () => {
      const s = reduce(emptyAuthorityGraphState(), event("agent.revoked", { agentId: "ghost" }, 1));
      expect(s.agents.size).toBe(0);
    });
  });

  describe("delegations", () => {
    it("adds, updates, and revokes delegations", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("delegation.created", delegation({ id: "d1" }), 1),
      );
      expect(s.delegations.get("d1")?.status).toBe("active");

      s = reduce(s, event("delegation.updated", delegation({ id: "d1", status: "revoking" }), 2));
      expect(s.delegations.get("d1")?.status).toBe("revoking");

      s = reduce(s, event("delegation.revoked", { delegationId: "d1" }, 3));
      expect(s.delegations.get("d1")?.status).toBe("revoked");
    });

    it("ignores a revoke for an unknown delegation", () => {
      const s = reduce(emptyAuthorityGraphState(), event("delegation.revoked", { delegationId: "nope" }, 1));
      expect(s.delegations.size).toBe(0);
    });
  });

  describe("collaborations (runtime peer-request edges)", () => {
    const collab = (p: Partial<Collaboration> & Pick<Collaboration, "id">): Collaboration => ({
      missionId: MISSION_ID,
      fromAgentId: "a1",
      toAgentId: "a2",
      ask: "Give me the figure I'm missing.",
      status: "requested",
      capabilityId: null,
      declineReason: null,
      createdAt: AT,
      updatedAt: AT,
      ...p,
    });

    it("adds a requested edge, then resolves it in place (same id)", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("collaboration.requested", collab({ id: "c1" }), 1),
      );
      expect(s.collaborations.get("c1")?.status).toBe("requested");

      s = reduce(
        s,
        event(
          "collaboration.resolved",
          collab({ id: "c1", status: "fulfilled", capabilityId: "cap1" }),
          2,
        ),
      );
      expect(s.collaborations.size).toBe(1);
      expect(s.collaborations.get("c1")?.status).toBe("fulfilled");
      expect(s.collaborations.get("c1")?.capabilityId).toBe("cap1");
    });

    it("records a declined resolution", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("collaboration.requested", collab({ id: "c1" }), 1),
      );
      s = reduce(
        s,
        event(
          "collaboration.resolved",
          collab({ id: "c1", status: "declined", declineReason: "over budget" }),
          2,
        ),
      );
      expect(s.collaborations.get("c1")?.status).toBe("declined");
      expect(s.collaborations.get("c1")?.declineReason).toBe("over budget");
    });
  });

  describe("capabilities", () => {
    it("tracks a purchase transitioning purchasing → acquired under one id", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("capability.purchasing", capability({ id: "c1", status: "purchasing" }), 1),
      );
      expect(s.capabilities.get("c1")?.status).toBe("purchasing");

      s = reduce(
        s,
        event("capability.acquired", capability({ id: "c1", status: "acquired", paymentTxId: "tx9" }), 2),
      );
      expect(s.capabilities.size).toBe(1);
      expect(s.capabilities.get("c1")?.status).toBe("acquired");
      expect(s.capabilities.get("c1")?.paymentTxId).toBe("tx9");
    });

    it("records a capability blocked by the budget-cap guardrail as failed", () => {
      const s = reduce(
        emptyAuthorityGraphState(),
        event(
          "capability.failed",
          capability({ id: "c2", status: "failed", paymentTxId: null }),
          1,
        ),
      );
      expect(s.capabilities.get("c2")?.status).toBe("failed");
      expect(s.capabilities.get("c2")?.paymentTxId).toBeNull();
    });
  });

  describe("report", () => {
    const report = {
      missionId: MISSION_ID,
      authorAgentId: "a_mgr",
      kind: "report",
      title: "Findings",
      summary: "From purchased data.",
      blocks: [
        { type: "text" as const, heading: "Trends", body: "Up.", cites: ["c1"] },
      ],
      createdAt: AT,
    };

    it("tracks synthesis lifecycle and lands the completed report", () => {
      let s = reduce(emptyAuthorityGraphState(), event("report.synthesizing", { agentId: "a_mgr" }, 1));
      expect(s.reportStatus).toBe("synthesizing");
      expect(s.report).toBeNull();

      s = reduce(s, event("report.completed", report, 2));
      expect(s.reportStatus).toBe("completed");
      expect(s.report?.title).toBe("Findings");
      const block = s.report?.blocks[0];
      expect(block?.type === "text" && block.cites).toEqual(["c1"]);
    });

    it("marks a failed synthesis without losing the rest of the graph", () => {
      let s = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      s = reduce(s, event("report.synthesizing", { agentId: "a_mgr" }, 2));
      s = reduce(s, event("report.failed", { agentId: "a_mgr", reason: "venice flake" }, 3));
      expect(s.reportStatus).toBe("failed");
      expect(s.report).toBeNull();
      expect(s.agents.size).toBe(1);
    });

    it("seeds the report from a snapshot (reload mid- or post-mission)", () => {
      const s = seed(snapshot({ report }));
      expect(s.report?.title).toBe("Findings");
      expect(s.reportStatus).toBe("completed");
      expect(seed(snapshot()).reportStatus).toBe("idle");
    });
  });

  describe("transactions", () => {
    it("accumulates transactions by id", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("transaction.updated", transaction({ id: "t1" }), 1),
      );
      s = reduce(s, event("transaction.updated", transaction({ id: "t2", kind: "x402-payment" }), 2));
      expect(s.transactions.size).toBe(2);
      expect(s.transactions.get("t2")?.kind).toBe("x402-payment");
    });
  });

  describe("budget.spent → spend pulse", () => {
    it("records lastSpend with the event seq and does not touch the agents map", () => {
      const s0 = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      const s1 = reduce(
        s0,
        event("budget.spent", { agentId: "a1", amount: "500000", reason: "x402: feed" }, 2),
      );

      expect(s1.lastSpend).toEqual({
        seq: 2,
        agentId: "a1",
        amount: "500000",
        reason: "x402: feed",
      });
      // budget.spent is a pure signal — agent budgets arrive via agent.updated,
      // so the agents map must be carried by reference, not rebuilt.
      expect(s1.agents).toBe(s0.agents);
    });

    it("keeps the latest spend (re-keyed by seq) so the pulse re-triggers", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event("budget.spent", { agentId: "a1", amount: "100", reason: "r1" }, 5),
      );
      s = reduce(s, event("budget.spent", { agentId: "a2", amount: "200", reason: "r2" }, 9));
      expect(s.lastSpend?.seq).toBe(9);
      expect(s.lastSpend?.agentId).toBe("a2");
    });
  });

  describe("capability.failed → failure pulse", () => {
    it("records lastFailure (owner, capability, code) alongside the failed capability", () => {
      const failed = capability({
        id: "c9",
        ownerAgentId: "a1",
        status: "failed",
        failure: {
          code: "budget-cap-exceeded",
          detail: "over the cap",
          delegationId: "d1",
          caveat: { type: "budget-cap", description: "cap", value: "1000000" },
        },
      });
      const s = reduce(emptyAuthorityGraphState(), event("capability.failed", failed, 7));

      expect(s.capabilities.get("c9")?.status).toBe("failed");
      expect(s.lastFailure).toEqual({
        seq: 7,
        agentId: "a1",
        capabilityId: "c9",
        code: "budget-cap-exceeded",
      });
    });

    it("keeps the latest failure (re-keyed by seq) so the red flash re-triggers", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event(
          "capability.failed",
          capability({
            id: "c1",
            status: "failed",
            failure: { code: "budget-cap-exceeded", detail: "", delegationId: null, caveat: null },
          }),
          3,
        ),
      );
      s = reduce(
        s,
        event(
          "capability.failed",
          capability({
            id: "c2",
            ownerAgentId: "a2",
            status: "failed",
            failure: { code: "authority-revoked", detail: "", delegationId: "d2", caveat: null },
          }),
          8,
        ),
      );
      expect(s.lastFailure?.seq).toBe(8);
      expect(s.lastFailure?.agentId).toBe("a2");
      expect(s.lastFailure?.code).toBe("authority-revoked");
    });
  });

  describe("inter-agent purchases → trade pulse", () => {
    it("records lastTrade when an acquired capability names a peer seller", () => {
      const product = capability({
        id: "c5",
        ownerAgentId: "manager",
        sellerAgentId: "specialist",
        name: "Research Agent — findings",
        price: "100000",
        status: "acquired",
      });
      const s = reduce(emptyAuthorityGraphState(), event("capability.acquired", product, 9));

      expect(s.capabilities.get("c5")?.sellerAgentId).toBe("specialist");
      expect(s.lastTrade).toEqual({
        seq: 9,
        buyerAgentId: "manager",
        sellerAgentId: "specialist",
        amount: "100000",
        capabilityName: "Research Agent — findings",
      });
    });

    it("leaves lastTrade untouched for an external (sellerless) purchase", () => {
      let s = reduce(
        emptyAuthorityGraphState(),
        event(
          "capability.acquired",
          capability({ id: "c1", ownerAgentId: "m", sellerAgentId: "sp", status: "acquired" }),
          4,
        ),
      );
      const before = s.lastTrade;
      s = reduce(
        s,
        event("capability.acquired", capability({ id: "c2", status: "acquired" }), 5),
      );
      expect(s.lastTrade).toBe(before); // the external buy didn't overwrite it
    });

    it("folds product.listed without changing graph state (timeline-only beat)", () => {
      const s0 = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      const s1 = reduce(
        s0,
        event(
          "product.listed",
          { agentId: "a1", name: "Test Agent — findings", price: "100000", endpoint: "http://x" },
          2,
        ),
      );
      expect(s1.agents).toEqual(s0.agents);
      expect(s1.capabilities.size).toBe(0);
      expect(s1.lastTrade).toBeNull();
    });
  });

  describe("immutability", () => {
    it("returns fresh collections without mutating prior state", () => {
      const s0 = reduce(emptyAuthorityGraphState(), event("agent.spawned", agent({ id: "a1" }), 1));
      const s1 = reduce(s0, event("agent.spawned", agent({ id: "a2" }), 2));

      expect(s0.agents.size).toBe(1);
      expect(s1.agents.size).toBe(2);
      expect(s1.agents).not.toBe(s0.agents);
    });
  });

  describe("folding a full mocked mission", () => {
    it("reconstructs the graph from an ordered event log", () => {
      const log: AuthorityEvent[] = [
        event("mission.created", mission({ status: "draft" }), 1),
        event("agent.spawned", agent({ id: "root", kind: "root", role: "Smart Account" }), 2),
        event("mission.updated", mission({ status: "planning" }), 3),
        event("agent.spawned", agent({ id: "mgr", kind: "manager", parentId: "root" }), 4),
        event("delegation.created", delegation({ id: "d1", fromAgentId: "root", toAgentId: "mgr" }), 5),
        event("agent.spawned", agent({ id: "res", role: "Research Agent", parentId: "mgr" }), 6),
        event("delegation.created", delegation({ id: "d2", fromAgentId: "mgr", toAgentId: "res" }), 7),
        event("capability.purchasing", capability({ id: "c1", ownerAgentId: "res" }), 8),
        event("transaction.updated", transaction({ id: "txp", kind: "x402-payment" }), 9),
        event("capability.acquired", capability({ id: "c1", ownerAgentId: "res", status: "acquired" }), 10),
        event("budget.spent", { agentId: "res", amount: "4500000", reason: "x402: feed" }, 11),
        event("mission.updated", mission({ status: "dissolving" }), 12),
        event("delegation.revoked", { delegationId: "d2" }, 13),
        event("agent.revoked", { agentId: "res" }, 14),
        event("mission.updated", mission({ status: "completed" }), 15),
      ];

      const final = log.reduce(reduce, emptyAuthorityGraphState());

      expect(final.mission?.status).toBe("completed");
      expect(final.agents.size).toBe(3); // root, manager, research

      expect(final.agents.get("res")?.status).toBe("revoked");
      expect(final.delegations.size).toBe(2);
      expect(final.delegations.get("d2")?.status).toBe("revoked");
      expect(final.capabilities.get("c1")?.status).toBe("acquired");
      expect(final.transactions.size).toBe(1);
      expect(final.lastSpend?.seq).toBe(11);
    });
  });
});

describe("seedAuthorityGraphFromSnapshot", () => {
  it("rebuilds maps keyed by id from a snapshot", () => {
    const s = seed(
      snapshot({
        mission: mission({ status: "executing" }),
        agents: [agent({ id: "root", kind: "root" }), agent({ id: "mgr", kind: "manager" })],
        delegations: [delegation({ id: "d1", fromAgentId: "root", toAgentId: "mgr" })],
        capabilities: [capability({ id: "c1", status: "acquired" })],
        transactions: [transaction({ id: "t1", kind: "delegation" })],
      }),
    );

    expect(s.mission?.status).toBe("executing");
    expect(s.agents.get("mgr")?.kind).toBe("manager");
    expect(s.delegations.get("d1")?.toAgentId).toBe("mgr");
    expect(s.capabilities.get("c1")?.status).toBe("acquired");
    expect(s.transactions.get("t1")?.kind).toBe("delegation");
  });

  it("starts with no spend pulse and disconnected (the live socket sets both)", () => {
    const s = seed(snapshot());
    expect(s.lastSpend).toBeNull();
    expect(s.connected).toBe(false);
    expect(s.agents.size).toBe(0);
  });

  it("folds live events on top of a seeded snapshot — the reload path", () => {
    // Reload mid-mission: snapshot captures state so far, then the live stream
    // continues from where it left off.
    const base = seed(
      snapshot({
        mission: mission({ status: "executing" }),
        agents: [agent({ id: "res", role: "Research Agent" })],
        delegations: [delegation({ id: "d2", toAgentId: "res", status: "active" })],
      }),
    );

    const later: AuthorityEvent[] = [
      event("delegation.revoked", { delegationId: "d2" }, 20),
      event("agent.revoked", { agentId: "res" }, 21),
      event("mission.updated", mission({ status: "completed" }), 22),
    ];
    const final = later.reduce(reduce, base);

    expect(final.mission?.status).toBe("completed");
    expect(final.delegations.get("d2")?.status).toBe("revoked");
    expect(final.agents.get("res")?.status).toBe("revoked");
  });

  it("a fresh seed does not alias the previous graph's collections (clean reset)", () => {
    const a = seed(snapshot({ agents: [agent({ id: "a1" })] }));
    const b = seed(snapshot({ agents: [agent({ id: "b1" })] }));
    expect(a.agents).not.toBe(b.agents);
    expect(b.agents.has("a1")).toBe(false);
    expect(b.agents.has("b1")).toBe(true);
  });
});
