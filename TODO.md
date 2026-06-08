# AuthorityOS — 10-Day Build Plan

> **Goal:** Ship a working demo where a user grants a budget from a MetaMask Smart
> Account, a Venice-powered Manager Agent spawns specialist agents via ERC-7710
> delegations, agents buy capabilities through x402, all txs relay gaslessly via
> 1Shot, and the whole thing renders as a **live authority graph** that grows,
> spends, and dissolves.

## North Star & Demo Script

The demo is the deliverable. Everything below serves this 3-minute flow:

1. User connects MetaMask, upgrades to a Smart Account, grants a scoped budget (e.g. 50 USDC).
2. User submits a mission: *"Research the 2026 NFT gaming market and draft a launch brief."*
3. Manager Agent (Venice) designs an org: creates a Research Agent + Writer Agent via ERC-7710, allocates sub-budgets.
4. Research Agent hits a wall, buys a premium data feed via x402, then spawns a Trend Specialist (redelegation).
5. Authority graph animates each delegation, spend, and capability purchase in real time (1Shot webhooks).
6. Mission completes → permissions revoked, budgets reclaimed, institution dissolves. Graph collapses back to the root account.

**Scope discipline:** A scripted-but-real happy path beats a flexible-but-flaky engine. Mock nothing that's a sponsor tech (Venice, ERC-7710, x402, 1Shot, Smart Accounts must be real). Mock/stub the *agent work product* (actual research content) freely.

## Tech Stack (proposed — confirm Day 1)

- **Frontend:** Next.js + TypeScript, wagmi/viem, React Flow (authority graph), Tailwind.
- **Smart Accounts + Delegation:** MetaMask Delegation Toolkit (ERC-7710 / ERC-4337).
- **Reasoning:** Venice AI API (Manager + specialist agent prompts).
- **Payments/Capabilities:** x402 (HTTP 402 paywalled capability services).
- **Relayer:** 1Shot Permissionless Relayer + webhook receiver.
- **Backend/Orchestrator:** Node service (could be Next.js API routes or a separate Express worker) holding agent loop + event stream (SSE/WebSocket) to the graph.
- **Chain:** an L2 testnet supported by Smart Accounts + 1Shot (confirm which — e.g. Base Sepolia / Linea).

---

## Day 0 (pre-work / setup, can overlap Day 1)

- [ ] Read all sponsor docs: MetaMask Delegation Toolkit, ERC-7710 spec, x402, 1Shot, Venice API.
- [ ] Collect API keys: Venice, 1Shot, an RPC provider, faucet testnet funds + testnet USDC.
- [ ] Confirm the target testnet is supported by **all** of: Smart Accounts, 1Shot relayer, x402 settlement, and has a USDC-like token. **This is the #1 integration risk — resolve before writing code.**
- [ ] Decide repo structure (monorepo: `/web`, `/orchestrator`, `/contracts-or-services`).

## Day 1 — Foundations & spikes

- [ ] Scaffold Next.js app + orchestrator service; CI lint/typecheck; `.env` plumbing.
- [ ] Wallet connect (wagmi) → upgrade EOA to MetaMask Smart Account; confirm on-chain.
- [ ] **Spike each sponsor SDK in isolation** (throwaway scripts, no UI):
  - [ ] Venice: send a prompt, get structured JSON back.
  - [ ] Delegation Toolkit: create one ERC-7710 delegation from the Smart Account to a throwaway key.
  - [ ] 1Shot: relay one trivial tx, receive one webhook.
  - [ ] x402: hit one 402-paywalled endpoint and pay it.
- [ ] **Exit criteria:** four green spikes. Any red spike → escalate / find workaround today.

## Day 2 — Authority model & data layer

- [ ] Define the core domain model: `Mission`, `Agent`, `Delegation` (edge), `Budget`, `Capability`, `Transaction`, `Event`.
- [ ] Design the **authority graph** as the canonical state: nodes = agents/account, edges = ERC-7710 delegations with scope + budget.
- [ ] Build the event store + event stream (SSE/WebSocket) the frontend will subscribe to. Every authority change emits an event.
- [ ] Persistence (SQLite/Postgres or in-memory for demo) — keep it minimal but real enough to replay a mission.
- [ ] Wire 1Shot webhook receiver → updates Transaction state → emits events.

## Day 3 — Delegation engine (the heart)

- [ ] Service: **create agent** = generate agent key + ERC-7710 delegation from parent, relayed via 1Shot, with scoped caveats (budget cap, allowed targets, expiry).
- [ ] Service: **redelegate** = an agent delegates a subset of its authority to a child (Trend Specialist case).
- [ ] Service: **revoke** = tear down a delegation; reclaim unspent budget.
- [ ] Enforce/encode budget caps as delegation caveats (not just app-level checks).
- [ ] Test the full delegate → redelegate → revoke lifecycle from scripts. **Exit criteria:** authority can flow root → agent → sub-agent and unwind cleanly, all on-chain via 1Shot.

## Day 4 — Manager Agent reasoning (Venice)

- [ ] Prompt design: given `(goal, budget)`, Venice returns a structured **org plan** (which specialists, their budgets, their permission scopes).
- [ ] Translate Venice's plan into delegation-engine calls (Day 3 services).
- [ ] Specialist agent prompts: each agent reasons about its subtask and decides next actions (do work / buy capability / spawn sub-agent / report done).
- [ ] Define a strict JSON action schema so Venice output maps deterministically to engine actions (guard against malformed output).
- [ ] **Exit criteria:** submitting a mission produces a real multi-agent delegation tree driven by Venice, no UI required yet.

## Day 5 — x402 capability acquisition

- [ ] Stand up 1–2 **real x402-paywalled capability services** (e.g. a "premium trend data" endpoint, an "analytics" endpoint) — can be our own tiny servers returning canned-but-plausible data behind HTTP 402.
- [ ] Agent flow: detect capability gap → pay via x402 (funds drawn within delegated budget) → receive capability → continue.
- [ ] Account x402 spend against the agent's budget cap; reflect spend in the graph.
- [ ] **Exit criteria:** Research Agent autonomously purchases a capability mid-mission and the spend is enforced against its delegated budget.

## Day 6 — Live authority graph UI

- [ ] React Flow graph: render account + agents as nodes, delegations as edges; subscribe to the event stream.
- [ ] Animate lifecycle events: node appears (agent created), edge draws (delegation), edge pulses (spend), node fades (revoked).
- [ ] Node detail panel: agent role, budget allocated/spent/remaining, capabilities held, current status.
- [ ] Edge detail: delegation scope, caveats, on-chain tx link (block explorer).
- [ ] **Exit criteria:** running a mission visibly grows and shrinks the graph live.

## Day 7 — End-to-end integration

- [ ] Connect the full chain: UI mission submit → Manager (Venice) → delegations (1Shot) → agent work → x402 → graph updates → revoke/dissolve.
- [ ] Mission lifecycle UI: create mission + set budget, watch progress, see completion + dissolution.
- [ ] Handle the **dissolve** path end-to-end: revoke all delegations, reclaim budgets, collapse graph to root.
- [ ] First full happy-path run. Expect breakage — this is a buffer-light day on purpose.

## Day 8 — Hardening & failure modes

- [ ] Error handling: tx failures, relayer delays, Venice malformed output, x402 payment failure, budget exhaustion.
- [ ] Idempotency + retries on webhook + relayer events (avoid double-spawning agents).
- [ ] Loading/pending states in graph (tx in-flight vs confirmed).
- [ ] Guardrails: hard budget ceiling enforced at delegation layer so a runaway agent can't overspend the root grant.
- [ ] Reproducibility: a "seeded mission" that reliably produces a good-looking graph for the demo.

## Day 9 — Demo polish & narrative

- [ ] Tighten the scripted demo mission so it always showcases: create → delegate → redelegate → x402 buy → revoke → dissolve.
- [ ] Visual polish: graph layout, animations, color-coding by status/budget, transitions.
- [ ] "Authority history" / timeline view — the visual record left after dissolution.
- [ ] Block-explorer links proving every edge is a real on-chain ERC-7710 delegation (judges will check this).
- [ ] Fallback plan: pre-recorded video + a "replay last mission" mode in case live testnet flakes during judging.

## Day 10 — Buffer, submission & pitch

- [ ] Full dress-rehearsal runs (≥3 clean end-to-end on the actual demo machine/network).
- [ ] README: architecture diagram, how each sponsor tech is used (Venice / Smart Accounts / ERC-7710 / x402 / 1Shot), setup steps.
- [ ] Record the demo video (primary submission asset).
- [ ] Write the pitch: the *programmable authority* thesis, what's genuinely novel, what's real vs scoped.
- [ ] Submit. Confirm all sponsor-track requirements are met (each sponsor usually has specific submission criteria — verify line by line).

---

## Risk Register (watch these all 10 days)

| Risk | Mitigation |
|---|---|
| Sponsor SDKs don't compose on one testnet | Resolve Day 0/1 spikes before building anything else |
| ERC-7710 redelegation harder than expected | Have a 2-level (root→agent) fallback if 3-level (→sub-agent) won't land |
| Venice output non-deterministic / malformed | Strict JSON schema + validation + retry; pre-seeded demo mission |
| Live testnet flaky during judging | Replay mode + recorded video fallback |
| Scope creep into "real" agent intelligence | Agent *work product* is mocked; only the *authority mechanics* must be real |
| 1Shot webhook latency breaks "live" feel | Optimistic UI for pending tx, reconcile on webhook |

## Definition of Done (for judging)

- A user can grant a budget from a real MetaMask Smart Account and watch a real, on-chain ERC-7710 authority tree form, spend (incl. x402), and dissolve — all gasless via 1Shot, all reasoning driven by Venice — rendered live in the authority graph, with every edge verifiable on a block explorer.
