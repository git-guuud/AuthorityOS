import { describe, expect, it } from "vitest";
import { isEventType, type AuthorityEvent } from "./events.js";

describe("isEventType", () => {
  const event: AuthorityEvent = {
    seq: 1,
    type: "agent.revoked",
    missionId: "m1",
    at: new Date().toISOString(),
    payload: { agentId: "a1" },
  };

  it("narrows to the matching event type", () => {
    if (isEventType(event, "agent.revoked")) {
      // payload is narrowed to { agentId: string } here
      expect(event.payload.agentId).toBe("a1");
    } else {
      throw new Error("expected agent.revoked to match");
    }
  });

  it("returns false for a non-matching type", () => {
    expect(isEventType(event, "mission.created")).toBe(false);
  });
});
