import { describe, expect, it } from "vitest";
import type {
  AuthorityEvent,
  Delegation,
  Mission,
  MissionReport,
  Transaction,
} from "@authorityos/shared";
import { Store } from "../store.js";
import { EventBus } from "../eventBus.js";
import { createMockPorts } from "../adapters/mock/index.js";
import { OrchestrationEngine } from "./engine.js";
import type { Clock, IdGenerator } from "../ports/index.js";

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
  it("runs the full lifecycle: plan → delegate → x402 → redelegate → dissolve", async () => {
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
    expect(statuses).toEqual([
      "planning",
      "executing",
      "dissolving",
      "completed",
    ]);

    // Authority tree: root → manager → {Research, Writer}; Research → Trend Specialist.
    const roles = snap.agents.map((a) => a.role).sort();
    expect(roles).toEqual(
      [
        "Manager Agent",
        "Research Agent",
        "Smart Account",
        "Trend Specialist",
        "Writer Agent",
      ].sort(),
    );

    // One delegation per non-root agent (manager + 2 specialists + 1 sub-agent).
    expect(snap.delegations).toHaveLength(4);

    // The Trend Specialist arrived via ERC-7710 redelegation, not a fresh delegation.
    const redelegations = snap.transactions.filter((t) => t.kind === "redelegation");
    expect(redelegations).toHaveLength(1);

    // x402 purchase happened and was charged against the Research Agent's budget.
    const research = snap.agents.find((a) => a.role === "Research Agent")!;
    expect(research.capabilityIds).toHaveLength(1);
    expect(BigInt(research.budget.spent)).toBeGreaterThan(0n);
    expect(snap.capabilities).toHaveLength(1);
    expect(snap.capabilities[0]!.status).toBe("acquired");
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
    // Reasoning that makes the Research Agent attempt a purchase 1 unit beyond
    // its delegated budget — the guardrail must reject it.
    const ports = createMockPorts();
    ports.reasoning.planAgentActions = ({ agentRole, budget }) => {
      if (agentRole === "Research Agent") {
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

    // The capability is recorded as failed, with no payment.
    expect(snap.capabilities).toHaveLength(1);
    const cap = snap.capabilities[0]!;
    expect(cap.status).toBe("failed");
    expect(cap.paymentTxId).toBeNull();

    // Nothing was charged against the Research Agent's budget.
    const research = snap.agents.find((a) => a.role === "Research Agent")!;
    expect(research.budget.spent).toBe("0");
    expect(research.capabilityIds).toHaveLength(0);

    // No x402 payment tx was ever relayed.
    expect(snap.transactions.some((t) => t.kind === "x402-payment")).toBe(false);

    // A capability.failed event surfaced for the live graph.
    const failedEvents = log.filter((e) => e.type === "capability.failed");
    expect(failedEvents).toHaveLength(1);
  });

  it("allows a purchase exactly at the budget ceiling (boundary)", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    ports.reasoning.planAgentActions = ({ agentRole, budget }) => {
      if (agentRole === "Research Agent") {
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
    const research = snap.agents.find((a) => a.role === "Research Agent")!;
    expect(research.budget.remaining).toBe("0");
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
    expect(report.sections.length).toBeGreaterThan(0);

    // Provenance: every cited source resolves to an ACQUIRED capability — the
    // chain a client follows to the x402 settle tx.
    const acquiredIds = new Set(
      snap.capabilities.filter((c) => c.status === "acquired").map((c) => c.id),
    );
    const cited = report.sections.flatMap((s) => s.sourceCapabilityIds);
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

  it("hands the actual purchased payloads to synthesis as sources", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    let seen: unknown;
    const original = ports.reasoning.synthesizeReport.bind(ports.reasoning);
    ports.reasoning.synthesizeReport = (input) => {
      seen = input;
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

    const input = seen as {
      goal: string;
      sources: Array<{ capabilityId: string; name: string; buyerRole: string; data: unknown }>;
    };
    expect(input.goal).toBe(mission.goal);
    // One source per acquired capability, carrying the payload the x402
    // purchase actually returned (the mock adapter's canned data shape).
    const snap = store.snapshot(mission.id)!;
    const acquired = snap.capabilities.filter((c) => c.status === "acquired");
    expect(input.sources).toHaveLength(acquired.length);
    expect(input.sources[0]!.capabilityId).toBe(acquired[0]!.id);
    expect(input.sources[0]!.name).toBe(acquired[0]!.name);
    expect(input.sources[0]!.buyerRole).toBe("Research Agent");
    expect(input.sources[0]!.data).toMatchObject({ capability: acquired[0]!.name });
  });

  it("survives a synthesis failure: report.failed, mission still completes", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    ports.reasoning.synthesizeReport = () =>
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

  it("skips synthesis when nothing was purchased (no sources, no report events)", async () => {
    const { store, events, log } = setup();
    const ports = createMockPorts();
    // No agent buys anything — there is no purchased data to write from.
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

    expect(store.snapshot(mission.id)!.mission.status).toBe("completed");
    expect(store.snapshot(mission.id)!.report).toBeNull();
    expect(log.some((e) => e.type.startsWith("report."))).toBe(false);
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

  it("rogue beat (un-fired): the overspend is blocked by the budget-cap caveat and the mission completes", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission, {
      rogueBeat: { endpoint: "http://localhost:4402/capabilities/trend-data" },
    });

    const snap = store.snapshot(mission.id)!;
    expect(snap.mission.status).toBe("completed");

    // The rogue is the LAST planned specialist (Writer Agent in the mock plan).
    const writer = snap.agents.find((a) => a.role === "Writer Agent")!;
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
    const { store, events, engine, log } = setup();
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
      rogueBeat: { endpoint: "http://localhost:4402/capabilities/trend-data" },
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
    const writer = snap.agents.find((a) => a.role === "Writer Agent")!;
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
        name: "Premium Trend Data Feed",
        endpoint: "http://localhost:4402/capabilities/trend-data",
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
    expect(snap.capabilities[0]!.name).toBe("Premium Trend Data Feed");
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
