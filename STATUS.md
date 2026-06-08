# AuthorityOS — Status

_Last updated: 2026-06-07_

## Current milestone: Day 1 — Foundations & scaffolding

### ✅ Completed

- **Monorepo scaffold** (pnpm workspace): `shared`, `orchestrator`, `web`.
- **`shared`** — canonical domain model (`Mission`, `Agent`, `Delegation`,
  `Budget`, `Capability`, `Transaction`) + append-only `AuthorityEvent`
  protocol with an exhaustiveness-checked event union. Unit tests for the
  event helper.
- **`orchestrator`** — Express server with:
  - in-memory mission store + snapshot API,
  - per-mission sequenced `EventBus` (tested),
  - SSE `/events` stream,
  - `POST /missions` that runs a **clearly-MOCKED** lifecycle (root → manager →
    specialists with fake delegations; every tx flagged `mocked: true`).
- **`web`** — Next.js (App Router) + wagmi (injected MetaMask) + React Query +
  React Flow + Tailwind. Connect-wallet, mission panel, and a live authority
  graph that folds the SSE event stream into nodes/edges.
- Root tooling: `.env.example`, `.npmrc`, `tsconfig.base.json`, `.gitignore`,
  `myTasks.md`.

### 🚧 In progress / next

- Install deps and verify typecheck + tests pass end-to-end.
- Day 1 SDK spikes (Venice / Delegation Toolkit / 1Shot / x402) — **blocked on
  human tasks** in `myTasks.md` (API keys + testnet confirmation).

### ⛔ Mocked (must be replaced — tracked in TODO.md)

- The entire mission lifecycle in `orchestrator/src/demoMission.ts`. No chain,
  Venice, x402, or 1Shot calls happen yet. Replacement schedule:
  - Day 3: real ERC-7710 delegate / redelegate / revoke via 1Shot.
  - Day 4: real Venice-driven org planning.
  - Day 5: real x402 capability purchases.

### 📌 Notes / decisions

- Chain placeholder: **Base Sepolia (84532)** — pending Day 0 confirmation that
  it supports Smart Accounts + 1Shot + x402 together.
- Persistence is in-memory (single process) — fine for the demo; revisit Day 2.
