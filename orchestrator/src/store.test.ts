import { describe, expect, it } from "vitest";
import type { AuthorityEvent, Mission } from "@authorityos/shared";
import { Store } from "./store.js";

const AT = "2026-06-08T00:00:00.000Z";

function mission(id: string): Mission {
  return {
    id,
    goal: "g",
    budget: "50000000",
    status: "draft",
    rootAccount: "0x1111111111111111111111111111111111111111",
    createdAt: AT,
    updatedAt: AT,
  };
}

function event(missionId: string, seq: number): AuthorityEvent {
  return {
    seq,
    type: "mission.updated",
    missionId,
    at: AT,
    payload: { ...mission(missionId), status: "executing" },
  };
}

describe("Store event log", () => {
  it("appends events in order for a mission", () => {
    const store = new Store();
    store.create(mission("m1"));
    store.appendEvent(event("m1", 1));
    store.appendEvent(event("m1", 2));
    store.appendEvent(event("m1", 3));
    expect(store.events("m1")?.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("returns undefined for an unknown mission (drives the 404)", () => {
    const store = new Store();
    expect(store.events("nope")).toBeUndefined();
  });

  it("ignores events for an unknown mission instead of throwing", () => {
    const store = new Store();
    expect(() => store.appendEvent(event("ghost", 1))).not.toThrow();
    expect(store.events("ghost")).toBeUndefined();
  });

  it("keeps each mission's log isolated", () => {
    const store = new Store();
    store.create(mission("m1"));
    store.create(mission("m2"));
    store.appendEvent(event("m1", 1));
    store.appendEvent(event("m2", 1));
    store.appendEvent(event("m2", 2));
    expect(store.events("m1")?.length).toBe(1);
    expect(store.events("m2")?.length).toBe(2);
  });

  it("returns a copy — callers cannot mutate the stored log", () => {
    const store = new Store();
    store.create(mission("m1"));
    store.appendEvent(event("m1", 1));
    const copy = store.events("m1")!;
    copy.push(event("m1", 99));
    expect(store.events("m1")?.map((e) => e.seq)).toEqual([1]);
  });

  it("includes the event log fold consistency: snapshot still works alongside the log", () => {
    const store = new Store();
    store.create(mission("m1"));
    store.appendEvent(event("m1", 1));
    expect(store.snapshot("m1")?.mission.id).toBe("m1");
    expect(store.events("m1")?.length).toBe(1);
  });
});
