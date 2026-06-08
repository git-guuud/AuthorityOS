/**
 * Live smoke test — Claude ReasoningPort (Day 4 brain).
 * Exit: real Claude designs an org from a goal+budget and decides a specialist's
 * actions, both mapped onto the port types. Proves the structured-output path
 * works end-to-end against the real SDK/model.
 *
 * Needs ANTHROPIC_API_KEY in repo-root .env. Costs a few cents of credits.
 *   pnpm --filter @authorityos/orchestrator spike:claude
 */
import { need, get, ok, fail } from "./_env.js";
import { ClaudeReasoningAdapter } from "../src/adapters/claude/index.js";

async function main() {
  need("ANTHROPIC_API_KEY"); // loaded into process.env; the SDK reads it
  const model = get("ANTHROPIC_MODEL", "claude-opus-4-8");
  process.env.ANTHROPIC_MODEL = model;

  const adapter = new ClaudeReasoningAdapter();
  const budget = "50000000"; // 50 USDC (6dp)

  const t0 = Date.now();
  const plan = await adapter.planOrg({
    goal: "Research the 2026 NFT gaming market and draft a launch brief.",
    budget,
  });
  ok(`planOrg (${model}) → ${plan.specialists.length} specialists in ${Date.now() - t0}ms`);
  console.log(JSON.stringify(plan, null, 2));

  const first = plan.specialists[0];
  if (first) {
    const actions = await adapter.planAgentActions({
      agentRole: first.role,
      objective: first.objective,
      budget: { allocated: first.budget, spent: "0", remaining: first.budget },
    });
    ok(`planAgentActions for "${first.role}" → ${actions.length} actions`);
    console.log(JSON.stringify(actions, null, 2));
  }
}

main().catch((e) => {
  fail("Claude reasoning spike threw", e);
  process.exit(1);
});
