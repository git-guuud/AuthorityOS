# AuthorityOS

**Temporary AI institutions powered by programmable authority.**

A user grants a budget from their MetaMask Smart Account; a Venice-driven Manager
Agent designs an organization, spawning specialist agents via real **ERC-7710**
delegations, buying capabilities through **x402**, and relaying every
authority transaction gaslessly via the **1Shot** relayer — all rendered as a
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
       │ MetaMask Smart Account              │ Venice · ERC-7710 · x402 · 1Shot
       ▼                                     ▼
   root authority                     on-chain authority graph
```

- **`shared/`** — canonical domain model + `AuthorityEvent` protocol (TS, no deps).
- **`orchestrator/`** — authoritative state, event bus, SSE stream, agent loop.
  Today runs a **MOCKED** lifecycle; sponsor integrations land per `TODO.md`.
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

| Capability            | Tech                        | State                |
| --------------------- | --------------------------- | -------------------- |
| Root authority        | MetaMask Smart Account       | wallet connect ✅ / upgrade ⛔ |
| Delegation graph      | ERC-7710 (Delegation Toolkit) | mocked ⛔            |
| Reasoning / planning  | Venice AI                   | mocked ⛔            |
| Capability purchases  | x402                        | mocked ⛔            |
| Gasless tx + webhooks | 1Shot relayer               | mocked ⛔            |

Mocked pieces are flagged in code and in `STATUS.md`; replacing them is the
substance of Days 3–7.
