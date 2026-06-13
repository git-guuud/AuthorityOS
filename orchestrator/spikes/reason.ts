/**
 * Live smoke test — the real Venice ReasoningPort (Day 4 brain), via the exact
 * wiring the server uses (createPorts()): a real LLM designs an org from a
 * goal+budget and decides a specialist's actions, both mapped onto the port types.
 *
 * Needs VENICE_API_KEY + VENICE_MODEL in repo-root .env. Costs a few cents.
 *   pnpm --filter @authorityos/orchestrator spike:reason
 */
import "./_env.js"; // side-effect: load repo-root .env into process.env
import { ok, fail } from "./_env.js";
import { createPorts } from "../src/adapters/index.js";

async function main() {
  const reasoning = createPorts().reasoning; // logs which provider was selected
  const budget = "50000000"; // 50 USDC (6dp)

  const t0 = Date.now();
  const graph = await reasoning.planOrg({
    goal: "Research the 2026 NFT gaming market and draft a launch brief.",
    budget,
  });
  ok(`planOrg → ${graph.nodes.length} nodes in ${Date.now() - t0}ms`);
  console.log(JSON.stringify(graph, null, 2));

  const first = graph.nodes[0];
  if (first) {
    const actions = await reasoning.planAgentActions({
      agentRole: first.role,
      objective: first.objective,
      budget: { allocated: first.budget, spent: "0", remaining: first.budget },
      capabilities: first.capabilities,
    });
    ok(`planAgentActions for "${first.role}" → ${actions.length} actions`);
    console.log(JSON.stringify(actions, null, 2));
  }
}

main().catch((e) => {
  fail("Reasoning spike threw", e);
  process.exit(1);
});
