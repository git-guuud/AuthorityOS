import { describe, expect, it } from "vitest";
import type { OrgGraph, OrgNode } from "@authorityos/shared";
import {
  MAX_CHILDREN_HARD_CAP,
  MAX_GRAPH_NODES,
  countDiscoveries,
  fallbackOrgGraph,
  topoOrder,
  validateOrgGraph,
} from "./orgGraph.js";

const BUDGET = "50000000"; // 50 USDC (6dp)

function node(partial: Partial<OrgNode> & { id: string }): OrgNode {
  return {
    role: partial.role ?? partial.id,
    objective: partial.objective ?? "do the thing",
    budget: partial.budget ?? "10000000",
    dependsOn: partial.dependsOn ?? [],
    capabilities: partial.capabilities ?? ["reasoning"],
    spawnOnDiscovery: partial.spawnOnDiscovery,
    gate: partial.gate,
    id: partial.id,
  };
}

function graph(nodes: OrgNode[], managerBudget = BUDGET): OrgGraph {
  return { summary: "test", managerBudget, nodes };
}

describe("validateOrgGraph", () => {
  it("accepts a good DAG with dependencies, growth, and a gate", () => {
    const g = graph([
      node({
        id: "lead",
        budget: "20000000",
        spawnOnDiscovery: { childRole: "Helper", perItemBudget: "5000000", maxChildren: 2 },
      }),
      node({ id: "writer", budget: "15000000", dependsOn: ["lead"] }),
      node({ id: "gate", budget: "1000000", dependsOn: ["writer"], gate: true, capabilities: [] }),
    ]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(true);
    expect(v.errors).toEqual([]);
  });

  it("rejects an empty graph", () => {
    expect(validateOrgGraph(graph([]), BUDGET).ok).toBe(false);
  });

  it("rejects a dependency cycle (not a DAG)", () => {
    const g = graph([
      node({ id: "a", dependsOn: ["b"] }),
      node({ id: "b", dependsOn: ["a"] }),
    ]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /cycle/.test(e))).toBe(true);
  });

  it("rejects a dangling dependsOn reference", () => {
    const g = graph([node({ id: "a", dependsOn: ["ghost"] })]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /unknown node "ghost"/.test(e))).toBe(true);
  });

  it("rejects a self-dependency", () => {
    const v = validateOrgGraph(graph([node({ id: "a", dependsOn: ["a"] })]), BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /depends on itself/.test(e))).toBe(true);
  });

  it("rejects duplicate node ids", () => {
    const g = graph([node({ id: "a", budget: "1000000" }), node({ id: "a", budget: "1000000" })]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /duplicate node id/.test(e))).toBe(true);
  });

  it("rejects node budgets summing past the manager's cap", () => {
    const g = graph([
      node({ id: "a", budget: "30000000" }),
      node({ id: "b", budget: "30000000" }), // 60M > 50M cap
    ]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /sum to .* > managerBudget/.test(e))).toBe(true);
  });

  it("rejects a managerBudget that exceeds the mission budget", () => {
    const g = graph([node({ id: "a", budget: "1000000" })], "60000000");
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /exceeds the mission budget/.test(e))).toBe(true);
  });

  it("rejects spawnOnDiscovery beyond the hard child cap", () => {
    const g = graph([
      node({
        id: "a",
        budget: "20000000",
        spawnOnDiscovery: {
          childRole: "H",
          perItemBudget: "1000000",
          maxChildren: MAX_CHILDREN_HARD_CAP + 1,
        },
      }),
    ]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /hard cap/.test(e))).toBe(true);
  });

  it("rejects spawnOnDiscovery that could redelegate more than the node's own budget", () => {
    const g = graph([
      node({
        id: "a",
        budget: "10000000",
        // 3 × 5M = 15M > the node's own 10M budget.
        spawnOnDiscovery: { childRole: "H", perItemBudget: "5000000", maxChildren: 3 },
      }),
    ]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /> its own budget/.test(e))).toBe(true);
  });

  it("rejects an unknown capability", () => {
    const g = graph([node({ id: "a", capabilities: ["telepathy" as never] })]);
    const v = validateOrgGraph(g, BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /unknown capability/.test(e))).toBe(true);
  });

  it("rejects a graph larger than the hard node cap", () => {
    const nodes = Array.from({ length: MAX_GRAPH_NODES + 1 }, (_, i) =>
      node({ id: `n${i}`, budget: "100000" }),
    );
    const v = validateOrgGraph(graph(nodes), BUDGET);
    expect(v.ok).toBe(false);
    expect(v.errors.some((e) => /max 8/.test(e))).toBe(true);
  });
});

describe("topoOrder", () => {
  it("orders dependencies before dependents (deterministic tie-break)", () => {
    const g = graph([
      node({ id: "writer", dependsOn: ["lead"] }),
      node({ id: "lead" }),
      node({ id: "gate", dependsOn: ["writer"] }),
    ]);
    const order = topoOrder(g);
    expect(order.indexOf("lead")).toBeLessThan(order.indexOf("writer"));
    expect(order.indexOf("writer")).toBeLessThan(order.indexOf("gate"));
  });

  it("returns fewer ids than nodes for a cyclic graph (how the validator spots it)", () => {
    const g = graph([
      node({ id: "a", dependsOn: ["b"] }),
      node({ id: "b", dependsOn: ["a"] }),
    ]);
    expect(topoOrder(g).length).toBeLessThan(g.nodes.length);
  });
});

describe("countDiscoveries", () => {
  it("returns the largest array length found in a payload", () => {
    expect(countDiscoveries({ data: [1, 2, 3, 4, 5] })).toBe(5);
    expect(countDiscoveries({ a: { items: [1, 2] }, b: [1, 2, 3] })).toBe(3);
  });

  it("returns 0 when there is no array (engine then defaults to maxChildren)", () => {
    expect(countDiscoveries({ mocked: true, capability: "x" })).toBe(0);
    expect(countDiscoveries(null)).toBe(0);
    expect(countDiscoveries("just a string")).toBe(0);
  });
});

describe("fallbackOrgGraph", () => {
  it("is always valid and carries a real dependency edge", () => {
    const fb = fallbackOrgGraph(BUDGET);
    expect(validateOrgGraph(fb, BUDGET).ok).toBe(true);
    // The Brief Writer consumes the Research Lead — even the safety net is a DAG.
    const writer = fb.nodes.find((n) => n.id === "brief-writer")!;
    expect(writer.dependsOn).toContain("research-lead");
  });
});
