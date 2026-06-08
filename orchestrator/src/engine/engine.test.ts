import { describe, expect, it } from "vitest";
import type { AuthorityEvent, Mission } from "@authorityos/shared";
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
});
