# AuthorityOS

**Temporary AI institutions powered by programmable authority.**

A user grants a budget from their MetaMask Smart Account; a Venice-driven Manager
Agent designs an organization, spawning specialist agents via real **ERC-7710**
delegations and buying capabilities through **x402** — all rendered as a
**live authority graph** that grows, spends, and dissolves.

See [`design.md`](./design.md) for the full vision and [`TODO.md`](./TODO.md)
for the 10-day build plan. Current state is in [`STATUS.md`](./STATUS.md).

## Architecture

```
┌──────────────┐    SSE events     ┌──────────────────┐
│   web/       │ ◀──────────────── │  orchestrator/   │
│  Next.js     │                   │  Express + agent │
│  wagmi       │ ── POST /missions ▶│  loop + EventBus │
│  React Flow  │                   │  (authoritative) │
└──────┬───────┘                   └────────┬─────────┘
       │ MetaMask Smart Account              │ Venice · ERC-7710 · x402
       ▼                                     ▼
   root authority                     on-chain authority graph
```

- **`shared/`** — canonical domain model + `AuthorityEvent` protocol (TS, no deps).
- **`orchestrator/`** — authoritative state, event bus, SSE stream, agent loop.
  Each port (reasoning / identity / delegation / payment) is mock by default and
  real via its `*_PROVIDER=real` env flag.
- **`web/`** — the product surface: connect wallet, launch mission, watch the
  authority graph evolve live.

## Quick start

```bash
pnpm install

# terminal 1 — orchestrator (http://localhost:4000)
pnpm dev:orchestrator

# terminal 2 — web (http://localhost:3000)
pnpm dev:web
```

Then open http://localhost:3000, connect MetaMask, and launch a mission to watch
the (currently mocked) authority graph form.

Checks:

```bash
pnpm typecheck   # all packages
pnpm test        # shared + orchestrator unit tests
```

## Configuration

Copy the example env files and fill them in — most values are **human-provided**
secrets tracked in [`myTasks.md`](./myTasks.md):

```bash
cp .env.example .env
cp orchestrator/.env.example orchestrator/.env
cp web/.env.local.example web/.env.local
```

## Status of sponsor integrations

Each port is independently swappable mock ↔ real via env flags
(`*_PROVIDER=real`); the real adapters are built and unit-proven. Live
fund-movement is the only remaining gap (needs testnet USDC in the root SA).

| Capability           | Tech                          | State                                  |
| -------------------- | ----------------------------- | -------------------------------------- |
| Root authority       | MetaMask Smart Account        | counterfactual SA + browser root-delegation signing ✅ |
| Delegation graph     | ERC-7710 (Delegation Toolkit) | real off-chain sign + parent-chaining ✅ (`DELEGATION_PROVIDER=real`) |
| Reasoning / planning | Venice AI                     | real LLM ✅ (`REASONING_PROVIDER=venice`) |
| Capability purchases | x402                          | real seller + buyer ✅; live settle pending USDC funding |

> **1Shot was evaluated and dropped (2026-06-10).** ERC-7710 makes delegation
> creation, redelegation, and revocation all off-chain, and the one on-chain
> action — the redemption that moves USDC — is settled by the x402 facilitator,
> leaving 1Shot no load-bearing role. See `STATUS.md` for the decision record.

Anything still mocked is flagged in code and in `STATUS.md`.
