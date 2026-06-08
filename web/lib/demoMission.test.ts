import { describe, expect, it } from "vitest";
import { DEMO_MISSION } from "./demoMission";
import { usdcToSmallestUnit } from "./orchestrator";

describe("DEMO_MISSION", () => {
  it("is a launchable canonical mission", () => {
    expect(DEMO_MISSION.goal.length).toBeGreaterThan(0);
    expect(Number(DEMO_MISSION.budgetUsdc)).toBeGreaterThan(0);
  });

  it("converts to a positive smallest-unit budget (50 USDC → 50_000_000)", () => {
    expect(usdcToSmallestUnit(DEMO_MISSION.budgetUsdc)).toBe("50000000");
  });
});

describe("usdcToSmallestUnit", () => {
  it("scales whole and fractional USDC by 6 decimals", () => {
    expect(usdcToSmallestUnit("1")).toBe("1000000");
    expect(usdcToSmallestUnit("1.5")).toBe("1500000");
    expect(usdcToSmallestUnit("0.000001")).toBe("1");
  });

  it("rounds sub-unit precision to the nearest unit", () => {
    expect(usdcToSmallestUnit("0.0000004")).toBe("0"); // < half a unit
    expect(usdcToSmallestUnit("0.0000006")).toBe("1"); // ≥ half a unit
  });

  it("returns \"0\" for blank or invalid input", () => {
    expect(usdcToSmallestUnit("")).toBe("0");
    expect(usdcToSmallestUnit("abc")).toBe("0");
    expect(usdcToSmallestUnit("-5")).toBe("0");
  });
});
