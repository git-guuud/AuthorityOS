/**
 * OrgGraph safety layer — the live-demo crash insurance for an LLM-designed org.
 *
 * `planOrg` returns an arbitrary graph the Manager (Venice) reasoned up. Before
 * the engine executes a single delegation, the graph is VALIDATED here: it must
 * be a real DAG (acyclic), every `dependsOn` must resolve, node budgets must sum
 * within the Manager's cap, data-driven growth must be bounded, and every
 * capability must be in the allowed set. Anything that fails → the engine runs
 * {@link fallbackOrgGraph} instead, so a misbehaving model can never crash a live
 * mission. Pure functions only (no chain / store / event work) — unit-testable.
 */

import type {
  OrgCapability,
  OrgGraph,
  OrgNode,
  TokenAmount,
} from "@authorityos/shared";

/** The closed set of capabilities a node may declare (Venice gateway routes). */
export const ALLOWED_CAPABILITIES: readonly OrgCapability[] = [
  "web-search",
  "reasoning",
  "image",
];

/** Hard ceiling on nodes in a single reasoned graph (excludes runtime spawns). */
export const MAX_GRAPH_NODES = 8;

/** Hard ceiling on `spawnOnDiscovery.maxChildren` for any one node. */
export const MAX_CHILDREN_HARD_CAP = 4;

export interface GraphValidation {
  ok: boolean;
  /** Human-readable reasons the graph was rejected (logged before fallback). */
  errors: string[];
}

/** Parse a TokenAmount to bigint, or null if it isn't a clean integer string. */
function toBigInt(value: unknown): bigint | null {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

/**
 * Topological order of the graph's node ids (Kahn's algorithm). Dependencies
 * come before dependents; ties break in declared order, so the order is
 * deterministic for a given graph. Unknown / self `dependsOn` refs are treated
 * as no-edge here (the validator reports them separately); a cyclic graph yields
 * an order SHORTER than `nodes` — which is exactly how {@link validateOrgGraph}
 * detects the cycle.
 */
export function topoOrder(graph: OrgGraph): string[] {
  const nodes = graph.nodes ?? [];
  const ids = new Set(nodes.map((n) => n.id));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>(); // dep id → ids that depend on it
  for (const n of nodes) indegree.set(n.id, 0);

  for (const n of nodes) {
    for (const dep of n.dependsOn ?? []) {
      if (dep === n.id || !ids.has(dep)) continue; // ignore self / dangling edges
      dependents.set(dep, [...(dependents.get(dep) ?? []), n.id]);
      indegree.set(n.id, (indegree.get(n.id) ?? 0) + 1);
    }
  }

  // Seed with indegree-0 nodes in declared order (deterministic tie-break).
  const queue = nodes.filter((n) => (indegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const left = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, left);
      if (left === 0) queue.push(dependent);
    }
  }
  return order;
}

/**
 * Validate a reasoned org graph against the mission budget. Returns every reason
 * it fails (not just the first) so the rejection is legible in the logs. A graph
 * that passes is safe for the topological executor to run.
 */
export function validateOrgGraph(
  graph: OrgGraph,
  missionBudget: TokenAmount,
): GraphValidation {
  const errors: string[] = [];
  if (!graph || typeof graph !== "object" || !Array.isArray(graph.nodes)) {
    return { ok: false, errors: ["graph: not an object with a `nodes` array"] };
  }
  const nodes = graph.nodes;
  if (nodes.length === 0) errors.push("graph has no nodes");
  if (nodes.length > MAX_GRAPH_NODES) {
    errors.push(`graph has ${nodes.length} nodes (max ${MAX_GRAPH_NODES})`);
  }

  // Node ids: present + unique (edges reference them).
  const ids = new Set<string>();
  let danglingOrSelf = false;
  for (const n of nodes) {
    if (typeof n.id !== "string" || n.id.length === 0) {
      errors.push("a node is missing its `id`");
      continue;
    }
    if (ids.has(n.id)) errors.push(`duplicate node id "${n.id}"`);
    ids.add(n.id);
  }

  // Budgets.
  const mission = toBigInt(missionBudget);
  const managerBudget = toBigInt(graph.managerBudget);
  if (mission === null) errors.push("mission budget is not a valid amount");
  if (managerBudget === null) {
    errors.push("managerBudget is not a valid amount");
  } else {
    if (managerBudget <= 0n) errors.push("managerBudget must be > 0");
    if (mission !== null && managerBudget > mission) {
      errors.push(
        `managerBudget ${graph.managerBudget} exceeds the mission budget ${missionBudget}`,
      );
    }
  }

  let budgetSum = 0n;
  for (const n of nodes) {
    const id = n.id || "<no-id>";
    const nodeBudget = toBigInt(n.budget);
    if (nodeBudget === null) {
      errors.push(`node "${id}" has an invalid budget`);
    } else {
      if (nodeBudget < 0n) errors.push(`node "${id}" has a negative budget`);
      budgetSum += nodeBudget;
    }

    // dependsOn refs must resolve, and a node can't depend on itself.
    for (const dep of n.dependsOn ?? []) {
      if (dep === n.id) {
        errors.push(`node "${id}" depends on itself`);
        danglingOrSelf = true;
      } else if (!ids.has(dep)) {
        errors.push(`node "${id}" depends on unknown node "${dep}"`);
        danglingOrSelf = true;
      }
    }

    // Capabilities must be in the allowed set.
    for (const cap of n.capabilities ?? []) {
      if (!ALLOWED_CAPABILITIES.includes(cap)) {
        errors.push(`node "${id}" declares unknown capability "${cap}"`);
      }
    }

    // spawnOnDiscovery must be bounded and affordable from the node's own cap.
    const spawn = n.spawnOnDiscovery;
    if (spawn) {
      if (!Number.isInteger(spawn.maxChildren) || spawn.maxChildren < 1) {
        errors.push(`node "${id}" spawnOnDiscovery.maxChildren must be an integer ≥ 1`);
      } else if (spawn.maxChildren > MAX_CHILDREN_HARD_CAP) {
        errors.push(
          `node "${id}" spawnOnDiscovery.maxChildren ${spawn.maxChildren} exceeds the hard cap ${MAX_CHILDREN_HARD_CAP}`,
        );
      }
      const perItem = toBigInt(spawn.perItemBudget);
      if (perItem === null || perItem <= 0n) {
        errors.push(`node "${id}" spawnOnDiscovery.perItemBudget must be > 0`);
      } else if (
        Number.isInteger(spawn.maxChildren) &&
        spawn.maxChildren >= 1 &&
        nodeBudget !== null &&
        perItem * BigInt(spawn.maxChildren) > nodeBudget
      ) {
        errors.push(
          `node "${id}" may redelegate ${perItem * BigInt(spawn.maxChildren)} ` +
            `(maxChildren × perItemBudget) > its own budget ${n.budget}`,
        );
      }
    }
  }
  if (managerBudget !== null && budgetSum > managerBudget) {
    errors.push(
      `node budgets sum to ${budgetSum} > managerBudget ${graph.managerBudget}`,
    );
  }

  // Acyclic — only meaningful once ids are unique and every edge resolves.
  if (ids.size === nodes.length && !danglingOrSelf && nodes.length > 0) {
    if (topoOrder(graph).length !== nodes.length) {
      errors.push("graph has a dependency cycle (not a DAG)");
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * The deterministic fallback institution — a tiny, always-valid DAG used when
 * `planOrg` returns a graph that fails {@link validateOrgGraph}. It still carries
 * one real dependency edge (a Brief Writer consuming a Research Lead's findings),
 * so even the safety net exercises the topological executor rather than collapsing
 * to a single node. The Manager keeps the full cap; the two nodes split 80% of it.
 */
export function fallbackOrgGraph(managerBudget: TokenAmount): OrgGraph {
  const cap = toBigInt(managerBudget) ?? 0n;
  const research = ((cap * 50n) / 100n).toString();
  const writer = ((cap * 30n) / 100n).toString();
  const nodes: OrgNode[] = [
    {
      id: "research-lead",
      role: "Research Lead",
      objective: "Gather the key data needed to answer the mission goal.",
      budget: research,
      dependsOn: [],
      // The data gatherer needs CURRENT facts — grant web-search, not just stale
      // training knowledge (reasoning kept as a fallback for timeless synthesis).
      capabilities: ["web-search", "reasoning"],
    },
    {
      id: "brief-writer",
      role: "Brief Writer",
      objective: "Draft the brief from the Research Lead's findings.",
      budget: writer,
      dependsOn: ["research-lead"],
      capabilities: ["reasoning"],
    },
  ];
  return {
    summary:
      "[FALLBACK] The reasoned org graph failed validation, so the institution " +
      "ran a deterministic two-node plan: a Research Lead gathers data and a " +
      "Brief Writer drafts from it.",
    managerBudget,
    nodes,
  };
}

/**
 * How many items a `spawnOnDiscovery` node "discovered" in what it bought — the
 * length of the largest array anywhere in its purchased payload (a Venice
 * web-search citation set, a result list, …). Returns 0 when the payload carries no
 * array, in which case the engine falls back to the node's `maxChildren`. Pure +
 * depth-bounded so a pathological payload can't blow the stack.
 */
export function countDiscoveries(data: unknown): number {
  let max = 0;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value == null) return;
    if (Array.isArray(value)) {
      max = Math.max(max, value.length);
      for (const item of value.slice(0, 50)) visit(item, depth + 1);
    } else if (typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) {
        visit(item, depth + 1);
      }
    }
  };
  visit(data, 0);
  return max;
}
