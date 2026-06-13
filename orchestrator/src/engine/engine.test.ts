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

    // 1 external purchase + 3 inter-agent work-product purchases (one per
    // specialist, bought by the Manager in the trade phase). All acquired.
    expect(snap.capabilities).toHaveLength(4);
    expect(snap.capabilities.every((c) => c.status === "acquired")).toBe(true);
    expect(snap.capabilities.filter((c) => c.sellerAgentId !== null)).toHaveLength(3);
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

    // The external capability is recorded as failed, with no payment. (The
    // trade phase's work-product purchases still happen — they're the Manager's
    // own spends, unaffected by the blocked external buy.)
    const failedCaps = snap.capabilities.filter((c) => c.status === "failed");
    expect(failedCaps).toHaveLength(1);
    const cap = failedCaps[0]!;
    expect(cap.name).toBe("Overpriced Oracle");
    expect(cap.paymentTxId).toBeNull();

    // Nothing was charged against the Research Agent's budget.
    const research = snap.agents.find((a) => a.role === "Research Agent")!;
    expect(research.budget.spent).toBe("0");
    expect(research.capabilityIds).toHaveLength(0);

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
    const cited = new Set(snap.report!.sections.flatMap((s) => s.sourceCapabilityIds));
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

  it("trade phase: every specialist sells its findings to the Manager (inter-agent settles)", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission);

    const snap = store.snapshot(mission.id)!;
    const manager = snap.agents.find((a) => a.kind === "manager")!;
    const specialists = snap.agents.filter((a) => a.kind === "specialist");
    expect(specialists).toHaveLength(3); // Research, Writer, Trend Specialist

    // One listing per specialist, each followed by the Manager's purchase.
    const listed = log.filter((e) => e.type === "product.listed");
    expect(listed).toHaveLength(3);
    expect(new Set(listed.map((e) => (e.payload as { agentId: string }).agentId))).toEqual(
      new Set(specialists.map((s) => s.id)),
    );

    // The Manager owns every work product; each carries the SELLER's agent id
    // (the provenance the graph renders as money along the org edge).
    const products = snap.capabilities.filter((c) => c.sellerAgentId !== null);
    expect(products).toHaveLength(3);
    for (const p of products) {
      expect(p.ownerAgentId).toBe(manager.id);
      expect(p.status).toBe("acquired");
      expect(p.price).toBe("100000"); // $0.10 each
      expect(p.paymentTxId).not.toBeNull();
      expect(specialists.some((s) => s.id === p.sellerAgentId)).toBe(true);
    }

    // Buyer-side accounting: the Manager's budget paid for all three.
    const managerAfter = snap.agents.find((a) => a.id === manager.id)!;
    expect(managerAfter.budget.spent).toBe("300000");
    expect(new Set(managerAfter.capabilityIds)).toEqual(new Set(products.map((p) => p.id)));

    // Ordering: each listing precedes its purchase, and the whole trade phase
    // runs after the work drains and before synthesis.
    const firstListedSeq = listed[0]!.seq;
    const acquiredProducts = log.filter(
      (e) =>
        e.type === "capability.acquired" &&
        (e.payload as { sellerAgentId: string | null }).sellerAgentId !== null,
    );
    expect(acquiredProducts).toHaveLength(3);
    expect(acquiredProducts[0]!.seq).toBeGreaterThan(firstListedSeq);
    const synthesizingSeq = log.find((e) => e.type === "report.synthesizing")!.seq;
    expect(acquiredProducts[2]!.seq).toBeLessThan(synthesizingSeq);
  });

  it("trade phase: the sold work product carries the seller's findings and purchased data", async () => {
    const { store, events } = setup();
    const ports = createMockPorts();
    let seen: { sources: Array<{ capabilityId: string; buyerRole: string; data: unknown }> } | undefined;
    const original = ports.reasoning.synthesizeReport.bind(ports.reasoning);
    ports.reasoning.synthesizeReport = (input) => {
      seen = input as typeof seen;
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
    const research = snap.agents.find((a) => a.role === "Research Agent")!;
    const researchProduct = snap.capabilities.find(
      (c) => c.sellerAgentId === research.id,
    )!;

    // The Manager's purchased work product reaches synthesis as a NARRATIVE
    // source: the seller's findings, but NOT the re-embedded raw payload — that
    // would double-feed the same data. The nested `purchasedSources` is stripped.
    const source = seen!.sources.find((s) => s.capabilityId === researchProduct.id)!;
    expect(source.buyerRole).toBe("Manager Agent");
    const data = source.data as Record<string, unknown>;
    expect(data.seller).toBe("Research Agent");
    expect(data.findings).toContain("Research complete");
    expect(data).not.toHaveProperty("purchasedSources");

    // The raw external payload is still present exactly once — as the Research
    // Agent's own direct-purchase source (where the data, and its citation, live).
    const rawSource = seen!.sources.find((s) => s.capabilityId === research.capabilityIds[0])!;
    expect(rawSource.buyerRole).toBe("Research Agent");
    expect(rawSource.data).toMatchObject({ capability: "CoinGecko — top gaming tokens" });
  });

  it("trade phase: a specialist fired mid-mission is skipped — no pay for revoked authority", async () => {
    const { store, events, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    // Fire the Writer the moment it finishes its work (before the trade phase).
    let fired: Promise<{ ok: boolean }> | undefined;
    events.subscribe((e) => {
      if (
        e.type === "agent.updated" &&
        e.payload.role === "Writer Agent" &&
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

    const writer = snap.agents.find((a) => a.role === "Writer Agent")!;
    // The fired Writer never listed or sold anything; the other two did.
    const listed = log.filter((e) => e.type === "product.listed");
    expect(listed.some((e) => (e.payload as { agentId: string }).agentId === writer.id)).toBe(
      false,
    );
    expect(listed).toHaveLength(2);
    expect(snap.capabilities.some((c) => c.sellerAgentId === writer.id)).toBe(false);
    // The mission still shipped its report from the remaining purchased parts.
    expect(snap.report).not.toBeNull();
  });

  it("rogue beat (un-fired): the overspend is blocked by the budget-cap caveat and the mission completes", async () => {
    const { store, engine, log } = setup();
    const mission = newMission();
    store.create(mission);

    await engine.runMission(mission, {
      rogueBeat: { endpoint: "http://localhost:4402/coingecko/coins/markets" },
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
      rogueBeat: { endpoint: "http://localhost:4402/coingecko/coins/markets" },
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
        name: "CoinGecko market data",
        endpoint: "http://localhost:4402/coingecko/coins/markets",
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
    expect(snap.capabilities[0]!.name).toBe("CoinGecko market data");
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
