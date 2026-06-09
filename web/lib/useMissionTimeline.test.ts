import { describe, expect, it } from "vitest";
import type { AuthorityEvent, Mission } from "@authorityos/shared";
import { mergeTimelineEvent, mergeTimelineEvents } from "./useMissionTimeline";

const MISSION_ID = "m1";
const AT = "2026-06-08T00:00:00.000Z";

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
    goal: "g",
    budget: "50000000",
    status: "planning",
    rootAccount: "0x1111111111111111111111111111111111111111",
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

const seqs = (events: AuthorityEvent[]) => events.map((e) => e.seq);

describe("mergeTimelineEvent", () => {
  it("appends a new event", () => {
    const e = event("mission.created", mission(), 1);
    expect(mergeTimelineEvent([], e)).toEqual([e]);
  });

  it("dedupes by seq (idempotent re-apply)", () => {
    const e = event("mission.created", mission(), 1);
    const once = mergeTimelineEvent([], e);
    const twice = mergeTimelineEvent(once, e);
    expect(twice).toBe(once); // unchanged reference — no-op
    expect(seqs(twice)).toEqual([1]);
  });

  it("keeps ascending seq order even if events arrive out of order", () => {
    let log: AuthorityEvent[] = [];
    log = mergeTimelineEvent(log, event("mission.created", mission(), 3));
    log = mergeTimelineEvent(log, event("mission.updated", mission({ status: "executing" }), 1));
    log = mergeTimelineEvent(log, event("mission.updated", mission({ status: "completed" }), 2));
    expect(seqs(log)).toEqual([1, 2, 3]);
  });

  it("does not mutate the input array", () => {
    const a = [event("mission.created", mission(), 1)];
    const b = mergeTimelineEvent(a, event("mission.updated", mission(), 2));
    expect(seqs(a)).toEqual([1]);
    expect(seqs(b)).toEqual([1, 2]);
  });
});

describe("mergeTimelineEvents — seed log + live overlap", () => {
  it("folds a seed log then overlapping live frames without duplication", () => {
    // Seed log (from GET /missions/:id/events) covers seq 1..3.
    const seed = [
      event("mission.created", mission(), 1),
      event("agent.spawned", {
        id: "a1",
        missionId: MISSION_ID,
        kind: "manager",
        role: "Manager",
        status: "active",
        address: "0xabc",
        parentId: null,
        budget: { allocated: "1000000", spent: "0", remaining: "1000000" },
        capabilityIds: [],
        createdAt: AT,
        updatedAt: AT,
      }, 2),
      event("budget.spent", { agentId: "a1", amount: "250000", reason: "data feed" }, 3),
    ];
    // Live stream re-delivers seq 3 (overlap) plus a new seq 4.
    const live = [
      event("budget.spent", { agentId: "a1", amount: "250000", reason: "data feed" }, 3),
      event("mission.updated", mission({ status: "completed" }), 4),
    ];

    let log = mergeTimelineEvents([], seed);
    log = mergeTimelineEvents(log, live);

    expect(seqs(log)).toEqual([1, 2, 3, 4]); // overlap deduped
  });

  it("survives 'dissolution' — revoke/dissolve events remain in the log", () => {
    const log = mergeTimelineEvents([], [
      event("delegation.created", {
        id: "d1",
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
      }, 1),
      event("delegation.revoked", { delegationId: "d1" }, 2),
      event("agent.revoked", { agentId: "a1" }, 3),
      event("mission.updated", mission({ status: "completed" }), 4),
    ]);
    // The full arc is retained even though the graph would now be empty.
    expect(log.map((e) => e.type)).toEqual([
      "delegation.created",
      "delegation.revoked",
      "agent.revoked",
      "mission.updated",
    ]);
  });
});
