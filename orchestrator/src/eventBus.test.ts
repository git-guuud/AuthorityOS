import { describe, expect, it } from "vitest";
import { EventBus } from "./eventBus.js";

describe("EventBus", () => {
  it("stamps monotonic per-mission sequence numbers", () => {
    const bus = new EventBus();
    const seen: number[] = [];
    bus.subscribe((e) => seen.push(e.seq));

    bus.publish({ type: "mission.updated", missionId: "m1", at: "t", payload: {} as never });
    bus.publish({ type: "mission.updated", missionId: "m1", at: "t", payload: {} as never });
    bus.publish({ type: "mission.updated", missionId: "m2", at: "t", payload: {} as never });

    expect(seen).toEqual([1, 2, 1]); // m1 -> 1,2 ; m2 -> 1
  });

  it("keeps publishing even if a listener throws", () => {
    const bus = new EventBus();
    let good = 0;
    bus.subscribe(() => {
      throw new Error("bad subscriber");
    });
    bus.subscribe(() => {
      good++;
    });
    bus.publish({ type: "mission.updated", missionId: "m1", at: "t", payload: {} as never });
    expect(good).toBe(1);
  });

  it("unsubscribe stops delivery", () => {
    const bus = new EventBus();
    let count = 0;
    const off = bus.subscribe(() => count++);
    bus.publish({ type: "mission.updated", missionId: "m1", at: "t", payload: {} as never });
    off();
    bus.publish({ type: "mission.updated", missionId: "m1", at: "t", payload: {} as never });
    expect(count).toBe(1);
  });
});
