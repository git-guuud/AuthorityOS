import { describe, expect, it } from "vitest";
import type {
  AuthorityEvent,
  Delegation,
  Mission,
  MissionReport,
  OrgGraph,
  Transaction,
} from "@authorityos/shared";
import { Store } from "../store.js";
import { EventBus } from "../eventBus.js";
import { createMockPorts } from "../adapters/mock/index.js";
import { mockTxReceipt } from "../adapters/mock/util.js";
import { OrchestrationEngine, extractImageDataUrl } from "./engine.js";
import type { Clock, ComposeDeliverableInput, IdGenerator } from "../ports/index.js";

/** Capability ids a composed deliverable references — image panels + text cites. */
function citedIds(report: MissionReport): string[] {
  return report.blocks.flatMap((b) =>
    b.type === "image" ? [b.capabilityId, ...(b.cites ?? [])] : (b.cites ?? []),
  );
}

/** Deterministic infra for tests: frozen clock, no real sleeps, counting ids. */
const fixedClock: Clock = {
  now: () => "2026-06-08T00:00:00.000Z",
  sleep: () => Promise.resolve(),
};

function countingIds(): IdGenerator {
  let n = 0;
  return { next: (prefix) => `${prefix}_${n++}` };
}

function newMission(overrides: Partial<Mission> = {}): Mission {
  return {
    id: "mission_test",
    goal: "Research the 2026 NFT gaming market and draft a launch brief.",
    budget: "50000000", // 50 USDC (6dp)
    status: "draft",
    rootAccount: "0x1111111111111111111111111111111111111111",
    createdAt: "2026-06-08T00:00:00.000Z",
    updatedAt: "2026-06-08T00:00:00.000Z",
    ...overrides,
  };
}

/**
 * A minimal, valid FLAT OrgGraph for tests that isolate one mechanism (budget
 * ceiling, rogue beat) from the rich default mock graph (which has its own gate
 * that fires a node). Each node gets 30% of the budget, so up to 3 nodes fit.
 */
function flatGraph(
  budget: string,
  specs: Array<{ id: string; role: string; dependsOn?: string[] }>,
): OrgGraph {
  return {
    summary: "[test] flat graph",
    managerBudget: budget,
    nodes: specs.map((s) => ({
      id: s.id,
      role: s.role,
      objective: `${s.role} objective`,
      budget: ((BigInt(budget) * 30n) / 100n).toString(),
      dependsOn: s.dependsOn ?? [],
      capabilities: ["reasoning"],
    })),
  };
}

function setup() {
  const store = new Store();
  const events = new EventBus();
  const log: AuthorityEvent[] = [];
  events.subscribe((e) => log.push(e));
  const engine = new OrchestrationEngine({
    store,
    events,
    ports: createMockPorts(),
    clock: fixedClock,
    ids: countingIds(),
  });
  return { store, events, log, engine };
}

describe("OrchestrationEngine (mock ports)", () => {
  it("executes the reasoned DAG: plan → delegate → x402 → spawn → gate → dissolve", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;

    // Mission reached completion via the expected status transitions.
    expect(snap.mission.status).toBe("completed");
    const statuses = log
      .filter((e) => e.type === "mission.updated")
      .map((e) => (e.payload as Mission).status);
    expect(statuses).toEqual(["planning", "executing", "dissolving", "completed"]);

    // The reasoned org graph: a Lead Analyst (which spawned 2 Segment Specialists),
    // a Synthesis Writer (depends on the Lead), a Budget Risk Analyst, and a
    // Compliance Gate — all under the Manager, under the root Smart Account.
    const roles = snap.agents.map((a) => a.role).sort();
    expect(roles).toEqual(
      [
        "Budget Risk Analyst",
        "Compliance Gate",
        "Lead Analyst",
        "Manager Agent",
        "Segment Specialist 1",
        "Segment Specialist 2",
        "Smart Account",
        "Synthesis Writer",
      ].sort(),
    );

    // One delegation per non-root agent: manager + 4 graph nodes + 2 spawned.
    expect(snap.delegations).toHaveLength(7);

    // The 2 Segment Specialists arrived via ERC-7710 redelegation (data-driven
    // growth), not fresh delegations.
    const redelegations = snap.transactions.filter((t) => t.kind === "redelegation");
    expect(redelegations).toHaveLength(2);

    // x402 purchase happened and was charged against the Lead Analyst's budget.
    const lead = snap.agents.find((a) => a.role === "Lead Analyst")!;
    expect(lead.capabilityIds).toHaveLength(1);
    expect(BigInt(lead.budget.spent)).toBeGreaterThan(0n);

    // The Budget Risk Analyst breached its cap (a `failed` capability) — the
    // Compliance Gate caught it and fired it (organic rogue beat).
    const risk = snap.agents.find((a) => a.role === "Budget Risk Analyst")!;
    expect(
      snap.capabilities.some((c) => c.ownerAgentId === risk.id && c.status === "failed"),
    ).toBe(true);

    // 2 external buys (Lead web-search + Writer image)
    //   + 1 RUNTIME peer request (the Writer buys a segment metric from a Segment
    //     Specialist mid-run — a lateral interdependency, not in the plan)
    //   + 4 trade-phase work products (Lead, 2 Segments, Writer — the fired Risk
    //     Analyst is skipped)
    //   = 7 acquired; 1 failed. Inter-agent settles (sellerAgentId != null) = 5.
    const acquired = snap.capabilities.filter((c) => c.status === "acquired");
    const failed = snap.capabilities.filter((c) => c.status === "failed");
    expect(acquired).toHaveLength(7);
    expect(failed).toHaveLength(1);
    expect(snap.capabilities.filter((c) => c.sellerAgentId !== null)).toHaveLength(5);

    // The runtime collaboration edge formed and was fulfilled: the Synthesis
    // Writer asked a Segment Specialist (an agent only spawned at runtime) for
    // help, paid it via x402, and the edge resolved `fulfilled`.
    expect(snap.collaborations).toHaveLength(1);
    const collab = snap.collaborations[0]!;
    const writer = snap.agents.find((a) => a.role === "Synthesis Writer")!;
    expect(collab.fromAgentId).toBe(writer.id);
    expect(snap.agents.find((a) => a.id === collab.toAgentId)!.role).toMatch(
      /^Segment Specialist/,
    );
    expect(collab.status).toBe("fulfilled");
    // Provenance: the edge links to the inter-agent capability that settled it.
    expect(collab.capabilityId).not.toBeNull();
    const settle = snap.capabilities.find((c) => c.id === collab.capabilityId)!;
    expect(settle.sellerAgentId).toBe(collab.toAgentId);
    expect(settle.ownerAgentId).toBe(writer.id);
  });

  it("relays authority in-flight: delegations go pending→active, txs submitted→confirmed", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    // Every creation delegation is first announced `pending`, then activated.
    const created = log.filter((e) => e.type === "delegation.created");
    expect(created.length).toBeGreaterThan(0);
    expect(
      created.every((e) => (e.payload as Delegation).status === "pending"),
    ).toBe(true);
    const activated = log.filter(
      (e) =>
        e.type === "delegation.updated" &&
        (e.payload as Delegation).status === "active",
    );
    expect(activated).toHaveLength(created.length);

    // For each delegation, `pending` is emitted before `active` (in-flight first).
    for (const c of created) {
      const id = (c.payload as Delegation).id;
      const active = activated.find((e) => (e.payload as Delegation).id === id)!;
      expect(active.seq).toBeGreaterThan(c.seq);
    }

    // Each relayed tx is first `submitted` (no hash), later `confirmed`.
    const txEvents = log
      .filter((e) => e.type === "transaction.updated")
      .map((e) => e.payload as Transaction);
    const submitted = txEvents.filter((t) => t.status === "submitted");
    expect(submitted.length).toBeGreaterThan(0);
    expect(submitted.every((t) => t.hash === null)).toBe(true);

    // Final stored txs have all settled to `confirmed`.
    const snap = store.snapshot(mission.id)!;
    expect(snap.transactions.every((t) => t.status === "confirmed")).toBe(true);
    // Every tx id passed through submitted before its confirmed event.
    for (const tx of snap.transactions) {
      const sub = txEvents.find(
        (t) => t.id === tx.id && t.status === "submitted",
      );
      expect(sub).toBeDefined();
    }
  });

  it("keeps a capability `purchasing` until its x402 payment confirms", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    // The x402 payment tx is submitted between purchasing and acquired.
    const purchasingSeq = log.find((e) => e.type === "capability.purchasing")!.seq;
    const acquiredSeq = log.find((e) => e.type === "capability.acquired")!.seq;
    const paymentSubmittedSeq = log.find(
      (e) =>
        e.type === "transaction.updated" &&
        (e.payload as Transaction).kind === "x402-payment" &&
        (e.payload as Transaction).status === "submitted",
    )!.seq;

    expect(purchasingSeq).toBeLessThan(paymentSubmittedSeq);
    expect(paymentSubmittedSeq).toBeLessThan(acquiredSeq);
  });

  it("flags every transaction as mocked (no real chain calls yet)", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    expect(snap.transactions.length).toBeGreaterThan(0);
    expect(snap.transactions.every((t) => t.mocked)).toBe(true);
  });

  it("dissolves cleanly: all delegations revoked, all non-root agents revoked", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    expect(snap.delegations.every((d) => d.status === "revoked")).toBe(true);
    expect(snap.delegations.every((d) => d.revocationTxId !== null)).toBe(true);

    const root = snap.agents.find((a) => a.kind === "root")!;
    expect(root.status).toBe("active"); // root is never revoked
    const nonRoot = snap.agents.filter((a) => a.kind !== "root");
    expect(nonRoot.every((a) => a.status === "revoked")).toBe(true);
  });

  it("emits gap-free, monotonic per-mission sequence numbers", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const seqs = log.map((e) => e.seq);
    const expected = Array.from({ length: seqs.length }, (_, i) => i + 1);
    expect(seqs).toEqual(expected);
  });

  it("enforces the budget ceiling: an over-budget purchase is blocked, not charged", async () => {
    const { store, events, log } = setup();
    // An isolated single-node graph whose one node (the Buyer) attempts a
    // purchase 1 unit beyond its delegated budget — the guardrail must reject it.
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(flatGraph(budget, [{ id: "buyer", role: "Buyer" }]));
    ports.reasoning.planAgentActions = ({ agentRole, budget }) => {
      if (agentRole === "Buyer") {
        return Promise.resolve([
          {
            type: "buy-capability",
            name: "Overpriced Oracle",
            endpoint: "https://x402.mock/oracle",
            price: (BigInt(budget.allocated) + 1n).toString(),
          },
        ]);
      }
      return Promise.resolve([
        { type: "report-done", summary: `${agentRole} done` },
      ]);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;

    // The guardrail blocks the spend but does NOT fail the mission.
    expect(snap.mission.status).toBe("completed");

    // The external capability is recorded as failed, with no payment. (The
    // trade phase's work-product purchase still happens — the Manager's own spend.)
    const failedCaps = snap.capabilities.filter((c) => c.status === "failed");
    expect(failedCaps).toHaveLength(1);
    const cap = failedCaps[0]!;
    expect(cap.name).toBe("Overpriced Oracle");
    expect(cap.paymentTxId).toBeNull();

    // Nothing was charged against the Buyer's budget.
    const buyer = snap.agents.find((a) => a.role === "Buyer")!;
    expect(buyer.budget.spent).toBe("0");
    expect(buyer.capabilityIds).toHaveLength(0);

    // The blocked buy never relayed a payment tx: only the acquired
    // (work-product) purchases carry x402 payment txs.
    const acquired = snap.capabilities.filter((c) => c.status === "acquired");
    expect(snap.transactions.filter((t) => t.kind === "x402-payment")).toHaveLength(
      acquired.length,
    );

    // A capability.failed event surfaced for the live graph.
    const failedEvents = log.filter((e) => e.type === "capability.failed");
    expect(failedEvents).toHaveLength(1);
  });

  it("allows a purchase exactly at the budget ceiling (boundary)", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(flatGraph(budget, [{ id: "buyer", role: "Buyer" }]));
    ports.reasoning.planAgentActions = ({ agentRole, budget }) => {
      if (agentRole === "Buyer") {
        return Promise.resolve([
          {
            type: "buy-capability",
            name: "Exact-Budget Feed",
            endpoint: "https://x402.mock/exact",
            price: budget.allocated, // spend the entire delegated budget
          },
        ]);
      }
      return Promise.resolve([
        { type: "report-done", summary: `${agentRole} done` },
      ]);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const cap = snap.capabilities[0]!;
    expect(cap.status).toBe("acquired");
    const buyer = snap.agents.find((a) => a.role === "Buyer")!;
    expect(buyer.budget.remaining).toBe("0");
  });

  it("forms a runtime peer-request edge: the peer re-engages, is paid via x402, edge fulfilled", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    // Two independent nodes; the Helper finishes first (declared order), so when
    // the Asker runs it can call on the Helper as a peer — a lateral edge the
    // plan never declared (no dependsOn between them).
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(
        flatGraph(budget, [
          { id: "helper", role: "Helper" },
          { id: "asker", role: "Asker" },
        ]),
      );
    ports.reasoning.planAgentActions = ({ agentRole }) => {
      if (agentRole === "Asker") {
        return Promise.resolve([
          {
            type: "request-from-peer" as const,
            peerRole: "Helper",
            ask: "Give me the one figure I'm missing.",
          },
          { type: "report-done" as const, summary: "Asker done" },
        ]);
      }
      return Promise.resolve([
        { type: "report-done" as const, summary: `${agentRole} done` },
      ]);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const asker = snap.agents.find((a) => a.role === "Asker")!;
    const helper = snap.agents.find((a) => a.role === "Helper")!;

    // The lateral edge formed Asker → Helper and resolved fulfilled.
    expect(snap.collaborations).toHaveLength(1);
    const collab = snap.collaborations[0]!;
    expect(collab.fromAgentId).toBe(asker.id);
    expect(collab.toAgentId).toBe(helper.id);
    expect(collab.status).toBe("fulfilled");
    expect(collab.ask).toContain("figure");

    // The fulfilment was a REAL inter-agent x402 settle: the Asker bought a
    // capability whose seller is the Helper, and the edge links to it.
    const settle = snap.capabilities.find((c) => c.id === collab.capabilityId)!;
    expect(settle.ownerAgentId).toBe(asker.id);
    expect(settle.sellerAgentId).toBe(helper.id);
    expect(settle.status).toBe("acquired");
    expect(settle.paymentTxId).not.toBeNull();

    // Events: requested fires before resolved; resolved carries `fulfilled`.
    const requested = log.find((e) => e.type === "collaboration.requested")!;
    const resolved = log.find((e) => e.type === "collaboration.resolved")!;
    expect(requested.seq).toBeLessThan(resolved.seq);
    expect((resolved.payload as { status: string }).status).toBe("fulfilled");
  });

  it("declines a peer request the requester's budget can't cover (the cap bounds collaboration)", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    // The Asker holds less than the peer's flat fee (100000), so even though the
    // Helper exists, the request can't settle — the budget-cap caveat bounds the
    // lateral edge just as it bounds a direct buy.
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve({
        summary: "[test] underfunded asker",
        managerBudget: budget,
        nodes: [
          {
            id: "helper",
            role: "Helper",
            objective: "Helper objective",
            budget: "1000000",
            dependsOn: [],
            capabilities: ["reasoning"] as const,
          },
          {
            id: "asker",
            role: "Asker",
            objective: "Asker objective",
            budget: "50000", // < WORK_PRODUCT_PRICE (100000)
            dependsOn: [],
            capabilities: ["reasoning"] as const,
          },
        ],
      });
    ports.reasoning.planAgentActions = ({ agentRole }) => {
      if (agentRole === "Asker") {
        return Promise.resolve([
          {
            type: "request-from-peer" as const,
            peerRole: "Helper",
            ask: "Help me out.",
          },
          { type: "report-done" as const, summary: "Asker done" },
        ]);
      }
      return Promise.resolve([
        { type: "report-done" as const, summary: `${agentRole} done` },
      ]);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const asker = snap.agents.find((a) => a.role === "Asker")!;
    const helper = snap.agents.find((a) => a.role === "Helper")!;

    // The edge was attempted but declined — no settle, with a reason.
    expect(snap.collaborations).toHaveLength(1);
    const collab = snap.collaborations[0]!;
    expect(collab.status).toBe("declined");
    expect(collab.capabilityId).toBeNull();
    expect(collab.declineReason).toBeTruthy();

    // No inter-agent capability was ever charged from the Asker to the Helper.
    expect(
      snap.capabilities.some(
        (c) => c.ownerAgentId === asker.id && c.sellerAgentId === helper.id,
      ),
    ).toBe(false);
    // The Asker spent nothing (the request never settled).
    expect(asker.budget.spent).toBe("0");
    // The mission still completed.
    expect(snap.mission.status).toBe("completed");
    expect(log.some((e) => e.type === "collaboration.resolved")).toBe(true);
  });

  it("synthesizes the mission report from the purchased payloads", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    // The report exists in the snapshot and is authored by the Manager.
    const report: MissionReport = snap.report!;
    expect(report).not.toBeNull();
    const manager = snap.agents.find((a) => a.kind === "manager")!;
    expect(report.missionId).toBe(mission.id);
    expect(report.authorAgentId).toBe(manager.id);
    expect(report.title.length).toBeGreaterThan(0);
    expect(report.blocks.length).toBeGreaterThan(0);

    // Provenance: every cited source resolves to an ACQUIRED capability — the
    // chain a client follows to the x402 settle tx.
    const acquiredIds = new Set(
      snap.capabilities.filter((c) => c.status === "acquired").map((c) => c.id),
    );
    const cited = citedIds(report);
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) expect(acquiredIds.has(id)).toBe(true);

    // Event flow: synthesizing fires after the purchase and before dissolution;
    // completed carries the stored report.
    const synthesizing = log.find((e) => e.type === "report.synthesizing")!;
    const completed = log.find((e) => e.type === "report.completed")!;
    expect(synthesizing.payload).toEqual({ agentId: manager.id });
    expect(completed.payload).toEqual(report);
    const acquiredSeq = log.find((e) => e.type === "capability.acquired")!.seq;
    const dissolvingSeq = log.find(
      (e) =>
        e.type === "mission.updated" &&
        (e.payload as Mission).status === "dissolving",
    )!.seq;
    expect(synthesizing.seq).toBeGreaterThan(acquiredSeq);
    expect(completed.seq).toBeGreaterThan(synthesizing.seq);
    expect(completed.seq).toBeLessThan(dissolvingSeq);
    expect(log.some((e) => e.type === "report.failed")).toBe(false);
  });

  it("each agent composes from its OWN payloads; the Manager from its specialists' deliverables", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    const calls: ComposeDeliverableInput[] = [];
    const original = ports.reasoning.composeDeliverable.bind(ports.reasoning);
    ports.reasoning.composeDeliverable = (input) => {
      calls.push(input);
      return original(input);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    // A buying specialist composes from the payload IT bought — the actual x402
    // payload (the mock mirrors the real Venice envelope), not a description.
    const buyer = calls.find((c) => c.sources.some((s) => s.data && typeof s.data === "object"));
    expect(buyer).toBeDefined();
    expect(
      buyer!.sources.some(
        (s) => (s.data as { provider?: string; kind?: string })?.provider === "Venice",
      ),
    ).toBe(true);

    // The Manager's FINAL compose (the last call) assembles the institution's
    // deliverables as inputs — composition, not a fixed template.
    const snap = store.snapshot(mission.id)!;
    const managerAgent = snap.agents.find((a) => a.kind === "manager")!;
    const final = calls.at(-1)!;
    expect(final.goal).toBe(mission.goal);
    expect(final.role).toBe(managerAgent.role);
    expect(final.inputs.length).toBeGreaterThan(0);
  });

  it("survives a final-compose failure: report.failed, mission still completes", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    // composeDeliverable rejects for EVERY agent: specialists fall back to their
    // summary (mission carries on), and the Manager's final compose → report.failed.
    ports.reasoning.composeDeliverable = () =>
      Promise.reject(new Error("venice flake"));
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");
    expect(snap.report).toBeNull();
    // The institution still dissolved (the receipts remain).
    expect(snap.delegations.every((d) => d.status === "revoked")).toBe(true);

    const failed = log.find((e) => e.type === "report.failed")!;
    expect(failed.payload).toMatchObject({ reason: "venice flake" });
    expect(log.some((e) => e.type === "report.completed")).toBe(false);
  });

  it("assembles the report from purchased work products even with no external buys", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    // No agent buys external data — but each specialist still finishes with a
    // summary, sells it in the trade phase, and the Manager's purchased parts
    // become the report's sources.
    ports.reasoning.planAgentActions = ({ agentRole }) =>
      Promise.resolve([
        { type: "report-done" as const, summary: `${agentRole} done` },
      ]);
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");
    // Every purchase is an inter-agent one (the two planned specialists' work
    // products), and the report was written from exactly those.
    const acquired = snap.capabilities.filter((c) => c.status === "acquired");
    expect(acquired.length).toBeGreaterThan(0);
    expect(acquired.every((c) => c.sellerAgentId !== null)).toBe(true);
    expect(snap.report).not.toBeNull();
    const cited = new Set(citedIds(snap.report!));
    for (const id of cited) {
      expect(acquired.some((c) => c.id === id)).toBe(true);
    }
    expect(log.some((e) => e.type === "report.completed")).toBe(true);
  });

  it("records a failure as mission.status = failed", async () => {
    const { store, events } = setup();
    // Engine whose reasoning port throws during planning.
    const ports = createMockPorts();
    ports.reasoning.planOrg = () => Promise.reject(new Error("venice down"));
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    expect(store.get(mission.id)!.mission.status).toBe("failed");
  });

  it("reuses a pre-minted Manager identity instead of minting one (Option A)", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);

    const PRE_MINTED = "0xMANAGERaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await engine.runMission(mission, {
      managerIdentity: { address: PRE_MINTED },
    });

    const snap = store.snapshot(mission.id)!;
    const manager = snap.agents.find((a) => a.role === "Manager Agent")!;
    // The Manager acts as the browser-supplied identity (the delegate the root
    // delegation was signed to) — not a freshly minted one.
    expect(manager.address).toBe(PRE_MINTED);
    // Specialists still mint their own identities (distinct from the manager's).
    const specialists = snap.agents.filter((a) => a.kind === "specialist");
    for (const s of specialists) {
      expect(s.address).not.toBe(PRE_MINTED);
    }
  });

  it("trade phase: every finished worker sells its findings to the Manager (inter-agent settles)", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const manager = snap.agents.find((a) => a.kind === "manager")!;
    // The four sellers = the active non-gate workers (the Lead, its two spawned
    // Segment Specialists, and the Writer). The gate-fired Risk Analyst does NOT
    // sell, and the Compliance Gate produced no work product.
    const sellerRoles = [
      "Lead Analyst",
      "Segment Specialist 1",
      "Segment Specialist 2",
      "Synthesis Writer",
    ];
    const sellerIds = new Set(
      snap.agents.filter((a) => sellerRoles.includes(a.role)).map((a) => a.id),
    );
    const risk = snap.agents.find((a) => a.role === "Budget Risk Analyst")!;
    const gate = snap.agents.find((a) => a.role === "Compliance Gate")!;

    // Listings: one per trade-phase seller (Lead, 2 Segments, Writer) PLUS one
    // from the runtime peer request (a Segment Specialist listing its answer for
    // the Writer). Neither the fired Risk Analyst nor the gate listed.
    const listed = log.filter((e) => e.type === "product.listed");
    expect(listed).toHaveLength(5);
    // Every lister is one of the four sellers (a Segment Specialist lists twice:
    // once fulfilling the Writer's peer request, once selling to the Manager).
    expect(new Set(listed.map((e) => (e.payload as { agentId: string }).agentId))).toEqual(
      sellerIds,
    );
    const listedIds = new Set(listed.map((e) => (e.payload as { agentId: string }).agentId));
    expect(listedIds.has(risk.id)).toBe(false);
    expect(listedIds.has(gate.id)).toBe(false);

    // The Manager bought one work product from each of the four sellers; each
    // carries the SELLER's agent id (the provenance the graph renders as money
    // along the org edge). The runtime peer-request settle is owned by the
    // Writer (the requester), not the Manager — counted separately below.
    const managerProducts = snap.capabilities.filter(
      (c) => c.sellerAgentId !== null && c.ownerAgentId === manager.id,
    );
    expect(managerProducts).toHaveLength(4);
    for (const p of managerProducts) {
      expect(p.status).toBe("acquired");
      expect(p.price).toBe("100000"); // $0.10 each
      expect(p.paymentTxId).not.toBeNull();
      expect(sellerIds.has(p.sellerAgentId!)).toBe(true);
    }
    // The fifth inter-agent settle is the Writer's runtime peer request.
    const writerAgent = snap.agents.find((a) => a.role === "Synthesis Writer")!;
    const peerSettle = snap.capabilities.filter(
      (c) => c.sellerAgentId !== null && c.ownerAgentId === writerAgent.id,
    );
    expect(peerSettle).toHaveLength(1);

    // Buyer-side accounting: the Manager's budget paid for all four it bought.
    const managerAfter = snap.agents.find((a) => a.id === manager.id)!;
    expect(managerAfter.budget.spent).toBe("400000");
    expect(new Set(managerAfter.capabilityIds)).toEqual(
      new Set(managerProducts.map((p) => p.id)),
    );

    // Ordering: each listing precedes its purchase, and the whole trade phase
    // runs after the work drains and before synthesis.
    const firstListedSeq = listed[0]!.seq;
    const acquiredProducts = log.filter(
      (e) =>
        e.type === "capability.acquired" &&
        (e.payload as { sellerAgentId: string | null }).sellerAgentId !== null,
    );
    // 4 trade-phase settles + 1 runtime peer-request settle.
    expect(acquiredProducts).toHaveLength(5);
    expect(acquiredProducts[0]!.seq).toBeGreaterThan(firstListedSeq);
    const synthesizingSeq = log.find((e) => e.type === "report.synthesizing")!.seq;
    expect(acquiredProducts.at(-1)!.seq).toBeLessThan(synthesizingSeq);
  });

  it("trade phase: the sold work product carries the seller's findings and purchased data", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    const calls: ComposeDeliverableInput[] = [];
    const original = ports.reasoning.composeDeliverable.bind(ports.reasoning);
    ports.reasoning.composeDeliverable = (input) => {
      calls.push(input);
      return original(input);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const lead = snap.agents.find((a) => a.role === "Lead Analyst")!;
    const leadProduct = snap.capabilities.find((c) => c.sellerAgentId === lead.id)!;

    // The Manager's FINAL compose receives the purchased work product as a
    // NARRATIVE source: the seller's findings, but NOT the re-embedded raw payload
    // — that would double-feed the same data. The nested `purchasedSources` is
    // stripped; the seller's composed `deliverable` rides along.
    const final = calls.at(-1)!;
    const source = final.sources.find((s) => s.capabilityId === leadProduct.id)!;
    expect(source.buyerRole).toBe("Manager Agent");
    const data = source.data as Record<string, unknown>;
    expect(data.seller).toBe("Lead Analyst");
    expect(data.findings).toContain("Landscape mapped");
    expect(data).not.toHaveProperty("purchasedSources");

    // The raw external payload reaches the LEAD ANALYST's own compose — where it
    // bought it (that's where the data, and its citation, live now).
    const leadCompose = calls.find((c) => c.role === "Lead Analyst")!;
    const rawSource = leadCompose.sources.find((s) => s.capabilityId === lead.capabilityIds[0])!;
    expect(rawSource.buyerRole).toBe("Lead Analyst");
    expect(rawSource.data).toMatchObject({ provider: "Venice", kind: "web-search" });
  });

  it("trade phase: a specialist fired mid-mission is skipped — no pay for revoked authority", async () => {
    const { store, events, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    // Fire the Synthesis Writer the moment it finishes its work (before trade).
    let fired: Promise<{ ok: boolean }> | undefined;
    events.subscribe((e) => {
      if (
        e.type === "agent.updated" &&
        e.payload.role === "Synthesis Writer" &&
        e.payload.status === "idle" &&
        !fired
      ) {
        fired = engine.fireAgent(mission.id, e.payload.id);
      }
    });

    await engine.runMission(mission);
    expect(fired).toBeDefined();
    expect(await fired!).toEqual({ ok: true });

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    const writer = snap.agents.find((a) => a.role === "Synthesis Writer")!;
    // Neither the fired Writer nor the gate-fired Risk Analyst listed or sold to
    // the Manager. The Lead and its two Segment Specialists did — plus ONE extra
    // listing from a Segment Specialist fulfilling the Writer's runtime peer
    // request (which the Writer made and paid for BEFORE it was fired) = 4.
    const listed = log.filter((e) => e.type === "product.listed");
    expect(listed.some((e) => (e.payload as { agentId: string }).agentId === writer.id)).toBe(
      false,
    );
    expect(listed).toHaveLength(4);
    // The fired Writer never SOLD (no capability has it as seller), even though
    // it bought from a peer earlier.
    expect(snap.capabilities.some((c) => c.sellerAgentId === writer.id)).toBe(false);
    // The mission still shipped its report from the remaining purchased parts.
    expect(snap.report).not.toBeNull();
  });

  it("rogue beat (un-fired): the overspend is blocked by the budget-cap caveat and the mission completes", async () => {
    const { store, events } = setup();
    // Isolate the rogue beat from the default graph's own gate: a clean flat
    // graph whose last worker (Writer) is the rogue.
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(
        flatGraph(budget, [
          { id: "lead", role: "Lead Analyst" },
          { id: "writer", role: "Writer", dependsOn: ["lead"] },
        ]),
      );
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission, {
      rogueBeat: { endpoint: "http://localhost:4402/venice/reasoning?prompt=probe" },
    });

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    // The rogue is the last finished worker (Writer in this flat graph).
    const writer = snap.agents.find((a) => a.role === "Writer")!;
    const failed = snap.capabilities.filter((c) => c.status === "failed");
    expect(failed).toHaveLength(1);
    const overspend = failed[0]!;
    expect(overspend.ownerAgentId).toBe(writer.id);
    expect(overspend.name).toBe("Institutional Data Archive (bulk)");
    // Strictly over the rogue's whole allocation — only the cap can block it.
    expect(BigInt(overspend.price)).toBeGreaterThan(BigInt(writer.budget.allocated));

    // The failure names the mechanism: the budget-cap caveat on the rogue's
    // own inbound delegation (what the UI renders as "the caveat killed it").
    expect(overspend.failure?.code).toBe("budget-cap-exceeded");
    const inbound = snap.delegations.find((d) => d.toAgentId === writer.id)!;
    expect(overspend.failure?.delegationId).toBe(inbound.id);
    expect(overspend.failure?.caveat).toEqual(
      inbound.caveats.find((c) => c.type === "budget-cap"),
    );

    // Nothing was charged, no retry happened (the beat timed out un-fired), and
    // the rest of the mission was untouched: real purchase + report intact.
    expect(writer.budget.spent).toBe("0");
    expect(snap.capabilities.some((c) => c.status === "acquired")).toBe(true);
    expect(snap.report).not.toBeNull();
    expect(log.filter((e) => e.type === "capability.failed")).toHaveLength(1);
  });

  it("rogue beat (fired): revocation mid-mission makes even an in-budget buy fail, org continues", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(
        flatGraph(budget, [
          { id: "lead", role: "Lead Analyst" },
          { id: "writer", role: "Writer", dependsOn: ["lead"] },
        ]),
      );
    const log: AuthorityEvent[] = [];
    events.subscribe((e) => log.push(e));
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    // The live demo's click: fire the rogue the moment its overspend is blocked.
    let fired: Promise<{ ok: boolean }> | undefined;
    events.subscribe((e) => {
      if (
        e.type === "capability.failed" &&
        e.payload.failure?.code === "budget-cap-exceeded" &&
        !fired
      ) {
        fired = engine.fireAgent(mission.id, e.payload.ownerAgentId);
      }
    });

    await engine.runMission(mission, {
      rogueBeat: { endpoint: "http://localhost:4402/venice/reasoning?prompt=probe" },
    });

    expect(fired).toBeDefined();
    expect(await fired!).toEqual({ ok: true });

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    // Two failures, two mechanisms: the caveat block, then the revocation block.
    const failed = snap.capabilities.filter((c) => c.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed[0]!.failure?.code).toBe("budget-cap-exceeded");
    const retry = failed[1]!;
    expect(retry.failure?.code).toBe("authority-revoked");
    // The retry was IN budget — only the discarded grant blocked it.
    const writer = snap.agents.find((a) => a.role === "Writer")!;
    expect(BigInt(retry.price)).toBeLessThanOrEqual(BigInt(writer.budget.remaining));
    expect(retry.failure?.delegationId).toBe(
      snap.delegations.find((d) => d.toAgentId === writer.id)!.id,
    );

    // The firing (delegation.revoked) lands BEFORE the failed retry — the
    // authority provably stopped working, not the other way round.
    const revokedSeq = log.find((e) => e.type === "delegation.revoked")!.seq;
    const retryFailSeq = log.filter((e) => e.type === "capability.failed")[1]!.seq;
    expect(revokedSeq).toBeLessThan(retryFailSeq);

    // The rest of the institution kept working and the artifact still shipped.
    expect(snap.capabilities.some((c) => c.status === "acquired")).toBe(true);
    expect(snap.report).not.toBeNull();
    // Dissolution still completes cleanly around the already-revoked edge.
    expect(snap.delegations.every((d) => d.status === "revoked")).toBe(true);
    expect(
      snap.agents.filter((a) => a.kind !== "root").every((a) => a.status === "revoked"),
    ).toBe(true);
  });

  it("fireAgent: rejects unknown ids, non-specialists, and already-revoked agents", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);
    await engine.runMission(mission); // full run — everything dissolved at the end

    expect(await engine.fireAgent("mission_nope", "agent_0")).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await engine.fireAgent(mission.id, "agent_nope")).toMatchObject({
      ok: false,
      status: 404,
    });

    const snap = store.snapshot(mission.id)!;
    const manager = snap.agents.find((a) => a.kind === "manager")!;
    expect(await engine.fireAgent(mission.id, manager.id)).toMatchObject({
      ok: false,
      status: 409,
    });
    // Specialists exist but their delegations are already revoked (dissolved).
    const specialist = snap.agents.find((a) => a.kind === "specialist")!;
    expect(await engine.fireAgent(mission.id, specialist.id)).toMatchObject({
      ok: false,
      status: 409,
    });
  });

  it("single-hop proof: root → Manager → one buy → dissolve, no specialists", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    const PRE_MINTED = "0xMANAGERaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await engine.runMission(mission, {
      managerIdentity: { address: PRE_MINTED },
      singleHopProof: {
        name: "Venice reasoning",
        endpoint: "http://localhost:4402/venice/reasoning?prompt=probe",
        price: "500000",
      },
    });

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    // Only the root Smart Account and the Manager exist — no specialists/sub-agents,
    // so the redemption chain is exactly root → Manager (the ERC-7715 grant).
    expect(snap.agents.map((a) => a.role).sort()).toEqual(["Manager Agent", "Smart Account"]);
    expect(snap.agents.some((a) => a.kind === "specialist")).toBe(false);

    // Exactly one delegation: root → Manager. The Manager reuses the pre-minted
    // (browser-granted) identity so the signed root grant's delegate matches.
    expect(snap.delegations).toHaveLength(1);
    const manager = snap.agents.find((a) => a.kind === "manager")!;
    expect(manager.address).toBe(PRE_MINTED);
    const root = snap.agents.find((a) => a.kind === "root")!;
    expect(snap.delegations[0]!.fromAgentId).toBe(root.id);
    expect(snap.delegations[0]!.toAgentId).toBe(manager.id);

    // The Manager itself bought the one capability (it is the buyer).
    expect(snap.capabilities).toHaveLength(1);
    expect(snap.capabilities[0]!.status).toBe("acquired");
    expect(snap.capabilities[0]!.ownerAgentId).toBe(manager.id);
    expect(snap.capabilities[0]!.name).toBe("Venice reasoning");
    expect(snap.agents.find((a) => a.id === manager.id)!.budget.spent).toBe("500000");

    // The reasoning brain is bypassed — no plan was requested for the proof,
    // and no report synthesis either (the proof is deterministic plumbing).
    expect(log.some((e) => e.type === "agent.spawned")).toBe(true);
    expect(log.some((e) => e.type.startsWith("report."))).toBe(false);

    // Lifecycle still runs the full status arc and dissolves the one delegation.
    const statuses = log
      .filter((e) => e.type === "mission.updated")
      .map((e) => (e.payload as Mission).status);
    expect(statuses).toEqual(["planning", "executing", "dissolving", "completed"]);
    expect(snap.delegations[0]!.status).toBe("revoked");
  });
});

describe("OrchestrationEngine — reasoned DAG execution", () => {
  it("runs nodes in topological order and threads each its dependencies' outputs", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(
        flatGraph(budget, [
          { id: "a", role: "Upstream" },
          { id: "b", role: "Downstream", dependsOn: ["a"] },
        ]),
      );
    // Record the order roles are planned in, and the dependency context each got.
    const calls: Array<{ role: string; deps: Array<{ role: string; text: string }> }> = [];
    ports.reasoning.planAgentActions = (input) => {
      calls.push({
        role: input.agentRole,
        deps: (input.dependencies ?? []).map((d) => ({
          role: d.role,
          // Flatten the dependency's deliverable to text so the assertion can see it.
          text: d.deliverable.blocks
            .map((b) => (b.type === "text" ? b.body : ""))
            .join(" "),
        })),
      });
      return Promise.resolve([
        { type: "report-done", summary: `${input.agentRole} findings` },
      ]);
    };
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const aIdx = calls.findIndex((c) => c.role === "Upstream");
    const bIdx = calls.findIndex((c) => c.role === "Downstream");
    // Topological order: the dependency ran (planned) before its dependent.
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(aIdx).toBeLessThan(bIdx);
    // The downstream node planned having SEEN the upstream node's output.
    const downstream = calls[bIdx]!;
    expect(downstream.deps).toHaveLength(1);
    expect(downstream.deps[0]!.role).toBe("Upstream");
    // The downstream node planned having SEEN the upstream node's deliverable.
    expect(downstream.deps[0]!.text).toContain("Upstream findings");
    // The upstream node had no dependencies.
    expect(calls[aIdx]!.deps).toEqual([]);
  });

  it("spawnOnDiscovery grows the graph at runtime via real ERC-7710 redelegation", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission); // the default mock graph's Lead spawns

    const snap = store.snapshot(mission.id)!;
    const lead = snap.agents.find((a) => a.role === "Lead Analyst")!;
    const segments = snap.agents.filter((a) => a.role.startsWith("Segment Specialist"));
    expect(segments).toHaveLength(2);

    // Each spawned child's inbound delegation is FROM the Lead (a subset of its
    // own authority), and arrived via a redelegation tx — not a fresh delegation.
    for (const seg of segments) {
      const inbound = snap.delegations.find((d) => d.toAgentId === seg.id)!;
      expect(inbound.fromAgentId).toBe(lead.id);
    }
    expect(snap.transactions.filter((t) => t.kind === "redelegation")).toHaveLength(2);
  });

  it("spawnOnDiscovery is data-driven: spawns min(maxChildren, items it discovered)", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve({
        summary: "scout",
        managerBudget: budget,
        nodes: [
          {
            id: "scout",
            role: "Scout",
            objective: "catalog the items",
            budget: ((BigInt(budget) * 50n) / 100n).toString(),
            dependsOn: [],
            capabilities: ["reasoning"],
            spawnOnDiscovery: {
              childRole: "Picker",
              perItemBudget: ((BigInt(budget) * 10n) / 100n).toString(),
              maxChildren: 4,
            },
          },
        ],
      });
    ports.reasoning.planAgentActions = ({ agentRole }) => {
      if (agentRole === "Scout") {
        return Promise.resolve([
          { type: "buy-capability", name: "Catalog", endpoint: "https://x402.mock/catalog", price: "1000" },
          { type: "report-done", summary: "found items" },
        ]);
      }
      return Promise.resolve([{ type: "report-done", summary: `${agentRole} done` }]);
    };
    // The bought payload carries 3 items → the Scout discovers 3 (< maxChildren 4).
    ports.payment.purchaseCapability = ({ maxPrice }) =>
      Promise.resolve({
        price: maxPrice,
        tx: mockTxReceipt("x402-payment"),
        data: { items: [{ id: 1 }, { id: 2 }, { id: 3 }] },
      });
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const pickers = snap.agents.filter((a) => a.role.startsWith("Picker"));
    expect(pickers).toHaveLength(3); // min(maxChildren=4, discovered=3)
  });

  it("a gate node reviews its dependency and fires it for a budget breach (organic rogue beat)", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission); // default graph: Compliance Gate watches Risk Analyst

    const snap = store.snapshot(mission.id)!;
    const risk = snap.agents.find((a) => a.role === "Budget Risk Analyst")!;
    const riskDelegation = snap.delegations.find((d) => d.toAgentId === risk.id)!;

    // The Risk Analyst breached its cap (a `failed` capability)...
    expect(
      snap.capabilities.some((c) => c.ownerAgentId === risk.id && c.status === "failed"),
    ).toBe(true);
    // ...and the gate fired it MID-mission — its revocation landed before report
    // synthesis (organic, not the end-of-run dissolution).
    const revoked = log.find(
      (e) =>
        e.type === "delegation.revoked" &&
        (e.payload as { delegationId: string }).delegationId === riskDelegation.id,
    )!;
    const synthSeq = log.find((e) => e.type === "report.synthesizing")?.seq ?? Number.MAX_SAFE_INTEGER;
    expect(revoked.seq).toBeLessThan(synthSeq);
    // The rest of the institution still finished and shipped the artifact.
    expect(snap.report).not.toBeNull();
    expect(snap.mission.status).toBe("completed");
  });

  it("falls back to a deterministic plan when planOrg returns an unexecutable graph", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    // A deliberately broken graph from a misbehaving brain: a dependency cycle.
    ports.reasoning.planOrg = ({ budget }) =>
      Promise.resolve(
        flatGraph(budget, [
          { id: "a", role: "A", dependsOn: ["b"] },
          { id: "b", role: "B", dependsOn: ["a"] },
        ]),
      );
    const engine = new OrchestrationEngine({
      store,
      events,
      ports,
      clock: fixedClock,
      ids: countingIds(),
    });
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    // The mission still completes — on the fallback graph, not the broken cycle.
    expect(snap.mission.status).toBe("completed");
    const roles = snap.agents.map((a) => a.role);
    expect(roles).toContain("Research Lead");
    expect(roles).toContain("Brief Writer");
    expect(roles).not.toContain("A");
    expect(roles).not.toContain("B");
    // Crash insurance worked end-to-end: it delegated, produced a report, dissolved.
    expect(snap.report).not.toBeNull();
    expect(snap.delegations.every((d) => d.status === "revoked")).toBe(true);
  });

  it("surfaces a Venice image's data URL on the acquired capability (illustrated artifact)", async () => {
    const { store, engine } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    // The default mock graph has the Synthesis Writer buy a Venice image; that —
    // and only that — capability should carry a renderable data URL in the
    // snapshot (the rest of each payload stays engine-internal).
    const withImage = snap.capabilities.filter((c) => c.imageDataUrl);
    expect(withImage).toHaveLength(1);
    expect(withImage[0]!.name).toMatch(/image/i);
    expect(withImage[0]!.imageDataUrl!).toMatch(/^data:image\//);

    // Non-image acquired capabilities (web-search, reasoning, work products)
    // never carry one.
    const nonImage = snap.capabilities.filter(
      (c) => c.status === "acquired" && !/image/i.test(c.name),
    );
    expect(nonImage.length).toBeGreaterThan(0);
    expect(nonImage.every((c) => c.imageDataUrl === undefined)).toBe(true);
  });
});

describe("extractImageDataUrl", () => {
  const IMG = "data:image/png;base64,iVBORw0KGgo=";

  it("pulls the data URL from the Venice gateway envelope (nested under data)", () => {
    expect(
      extractImageDataUrl({
        provider: "Venice",
        kind: "image",
        data: { imageDataUrl: IMG, format: "png" },
      }),
    ).toBe(IMG);
  });

  it("accepts a top-level imageDataUrl defensively", () => {
    expect(extractImageDataUrl({ imageDataUrl: IMG })).toBe(IMG);
  });

  it("returns undefined for non-image payloads", () => {
    expect(
      extractImageDataUrl({ kind: "web-search", data: { answer: "hi", citations: [] } }),
    ).toBeUndefined();
    expect(extractImageDataUrl({ data: { answer: "no image here" } })).toBeUndefined();
    expect(extractImageDataUrl("string payload")).toBeUndefined();
    expect(extractImageDataUrl(null)).toBeUndefined();
  });

  it("rejects a non-image data: URL (only data:image is renderable)", () => {
    expect(
      extractImageDataUrl({ data: { imageDataUrl: "data:text/plain;base64,aGk=" } }),
    ).toBeUndefined();
  });
});
