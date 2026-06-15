# AuthorityOS

**Temporary AI institutions powered by programmable, on-chain authority.**

A user grants a budget-capped spending mandate from their own MetaMask account. A
Venice-driven Manager Agent **designs an organization for the goal** — a graph of
specialist agents with data dependencies, sub-teams it grows at runtime when it
discovers it needs them, and review gates that can fire a misbehaving agent —
sub-delegating slices of that budget via real **ERC-7710** delegations. When an
agent needs a paid capability it pays for it with **x402** — by _redeeming its
delegation_, so the USDC moves from the user's account, bounded on-chain by every
budget cap in the chain, and the agents themselves never hold a cent. Agents even
**hire each other** (a real agent-to-agent x402 settle along the org chart). The
institution delivers a finished, **illustrated artifact**, then dissolves — rendered
the whole way as a **live authority graph** that grows, spends, coordinates, and fades.

> **What this actually demonstrates.** The load-bearing idea is a single primitive:
> _give software a capped, revocable, on-chain spending mandate, and it can pay for
> services without ever custodying your funds — every spend provable and bounded by
> the chain itself, not by trusting the agent's code._ The on-chain authority and
> payment mechanics are **real**, and so is the work product: the seller is a
> metered **x402-gated gateway in front of Venice AI** — agents pay per call for
> web-search, reasoning, and image generation — see [What's real vs. what's mocked](#whats-real-vs-whats-mocked).

See [`design.md`](./design.md) for the original vision and [`STATUS.md`](./STATUS.md)
for the detailed build log.

---

## Why each technology was used

This project's whole point is the _authority model_, so the stack was chosen edge by
edge to make one claim true: **a budget-capped delegation, redeemed on-chain, that an
autonomous agent cannot exceed.** Here is the reasoning behind each choice.

### MetaMask Smart Accounts — the account model that makes delegation possible

A plain EOA can _author_ and ECDSA-sign a delegation off-chain, but redeeming a
re-delegated authority calls `isValidSignature` (**ERC-1271**) on the delegator at
settle — and an EOA has no contract code, so it reverts. Delegation chains therefore
require accounts that are **smart contracts with a 1271 signer**. MetaMask Smart
Accounts (via `@metamask/smart-accounts-kit`) give us exactly that, plus deterministic
addresses so the demo replays identically every run.

### ERC-7710 (Delegation Framework) — the authority primitive

ERC-7710 is _the entire thesis_. It lets one account grant another a **scoped,
caveat-constrained subset** of its authority — here, an ERC-20 (USDC) budget cap. Two
properties make it the right tool:

- **Creation, re-delegation, and revocation are all off-chain.** A delegation is an
  EIP-712 message; granting authority is just signing it. No gas, no tx, no
  broadcast — authority is _held_, not _posted_. The only on-chain action in the
  entire system is the redemption that actually moves money.
- **Parent-chaining composes.** `createDelegation({ parentDelegation })` sets
  `authority = hash(parent)`, so a child grant is a provable _subset_ of authority the
  delegator genuinely holds — not a fresh grant minted from thin air. A leaf agent's
  redemption presents the whole chain `leaf → … → root`, and the DelegationManager
  enforces _every_ cap along the way. A runaway agent physically cannot overspend the
  root mandate.

### ERC-7715 (Advanced Permissions) — the root edge the facilitator accepts

The very first edge — the user's account → the Manager — can't be signed by our
server (we don't hold the user's key), and it has a second constraint: the MetaMask
x402 facilitator **only settles for accounts that are EIP-7702 smart accounts**, and
it rejected our earlier counterfactual (ERC-4337/factory) Smart Account model. ERC-7715
Advanced Permissions (`wallet_grantPermissions`) solves both at once: the dapp requests
a budget-scoped permission, and **MetaMask upgrades the user's EOA in place to a 7702
account and signs the grant** — returning the exact `{ permissionsContext,
delegationManager }` shape our payment layer feeds the facilitator. One browser prompt,
the right account model, no key custody. (Requires MetaMask Flask 13.9+.)

### EIP-7702 — upgrading the orchestrator's agents in place

The _intermediate_ agents (Manager, specialists) must also be valid 1271 signers when
their hop is redeemed on-chain. Rather than deploy a contract per agent, we use the
same account model the facilitator forces on the root: each agent is a deterministic
EOA the orchestrator controls, **upgraded in place via an EIP-7702 type-4 authorization**
to the `EIP7702StatelessDeleGator` implementation. The agent signs its own
authorization; a separate funded **gas sponsor** submits the tx — so agent keys stay
fund-free (the user's money never leaves the delegation chain). Crucially, this upgrade
is only needed for a hop that is actually _redeemed_; granting/re-delegating authority
stays off-chain (EIP-712 needs no code), so the off-chain-authority thesis holds intact.

### x402 — pay-per-call settlement, and the one on-chain action

Capabilities are sold behind real HTTP-402 paywalls (`@metamask/x402` +
`@x402/core`). x402 was chosen because it is the moment the authority becomes _money_:
the buyer doesn't pay from its own balance — it presents the **ERC-7710 redemption**,
and MetaMask's hosted **facilitator** submits `redeemDelegations`, pulling USDC from the
user's account bounded by the on-chain caps. So x402 settles the _only_ on-chain action
in the system, and it does so over the exact permission context ERC-7715/7710 produce.
The seller side (`services/capabilities`) is itself a real, shippable thing: any
endpoint, gated, paid per request in USDC, no accounts or invoices.

### Venice AI — the reasoning brain (sponsor track)

Venice is the **operating system for organizational design** here, not just a chat
call. Given a goal + budget it returns a whole **org graph** — specialists, their
`dependsOn` data dependencies (so a Writer builds on a Researcher), optional
`spawnOnDiscovery` growth, and review `gate`s — which the engine validates (acyclic,
budgets ≤ cap, capabilities allow-listed) and topologically executes. Each agent then
reasons about its own next moves, mapped onto a closed action set: `buy-capability`,
`spawn-subagent`, **`request-from-peer`** (ask a teammate for help at runtime), and
`report-done`. Finally each agent **composes its deliverable** from what it bought +
what it received, recursively, up to the Manager's final artifact. Everything goes
through Venice (OpenAI-compatible, `response_format: json_schema`) under **strict JSON
schemas** validated in code, with a deterministic fallback if a graph is unexecutable —
nothing is hard-coded, but nothing is free-form either. We run a **multi-model split**:
Venice's strongest open model for org design + artifact composition, a fast model for
per-agent grunt work, an image model for media. The budget _math_ is done in our code
(the LLM returns fractional shares; exact `TokenAmount`s computed with bigint, no float
drift), so the model never controls real money directly. The LLM is the only paid line
item, billed off-chain to the Venice account; the on-chain USDC demo stays free on Base Sepolia.

### Why `smart-accounts-kit`, not `delegation-toolkit`

`@metamask/delegation-toolkit@0.13` is frozen and emits the _old_ ERC-7715 wire schema,
which current Flask rejects. The toolkit was renamed to `@metamask/smart-accounts-kit`
(1.6.0), which emits the schema Flask wants _and_ ships `createx402DelegationProvider`
— the helper that mints the buyer→facilitator redeemer sub-hop. Both `web` and
`orchestrator` are on it; viem is pinned to one version tree-wide so signed delegations
and accounts pass between wagmi, the kit, and our code without type-identity breaks.

### Why 1Shot was evaluated and dropped

A relayer like 1Shot only helps if there's an on-chain tx to relay from a third party.
But ERC-7710 makes creation/re-delegation/revocation all off-chain, and the _one_
on-chain action — the redemption — is already settled by the x402 facilitator.
Revocation (`disableDelegation`) is delegator-gated, so a relayer's call would revert.
Net: no honest, load-bearing role. Revocation is now an off-chain teardown (discard the
signed grant so it can never be redeemed). See `STATUS.md` for the full decision record.

---

## How a mission flows, end to end

```
1. GRANT     Browser: user requests an ERC-7715 permission → MetaMask upgrades the
             EOA to 7702 and signs a budget-capped grant (user's account → Manager).
2. INGEST    Orchestrator stores the opaque permission context; that root edge is REAL.
3. PLAN      Venice designs the org GRAPH: specialists, their data dependencies, any
             runtime-growth + review gates. The Manager holds the full budget; the
             validated graph is executed in topological order (deps before dependents).
4. DELEGATE  Each Manager→specialist edge is signed off-chain (ERC-7710), parent-chained
             onto the decoded 7715 root → one continuous authority path to the user's EOA.
             A node may grow a sub-team at runtime via real re-delegation when it
             discovers it needs one.
5. BUY       An agent hits an x402 paywall. It redeems its delegation chain: the adapter
             upgrades every intermediate agent EOA (EIP-7702), mints a buyer→facilitator
             sub-hop, and hands the chain to the facilitator, which settles redeemDelegations.
             USDC moves from the user's EOA → the seller's payTo, capped at every hop.
6. COORDINATE Agents hire each other: a node can request work from a peer at runtime, and
             every finished specialist sells its work product to the Manager — each a real
             inter-agent x402 settle along the org chart. A gate fires any agent that
             breaches its budget caveat.
7. DELIVER   The Manager composes the final illustrated artifact from the institution's
             deliverables + purchased data; every claim/panel cites the capability (→ the
             on-chain settle) it came from.
8. DISSOLVE  Every delegation is torn down (off-chain); agents fade. The artifact and the
             receipts remain — the institution existed only for the mission.
```

Every step emits an `AuthorityEvent` over SSE; the web app folds them into the live
authority graph and a timeline. A real settle surfaces as a clickable **BaseScan link**
on the paying node; anything still mocked shows a clear "mocked" badge.

---

## Architecture

```
┌──────────────┐    SSE /events    ┌──────────────────────┐
│   web/       │ ◀──────────────── │  orchestrator/       │
│  Next.js     │                   │  Express · agent loop │
│  wagmi       │ ── POST /missions ▶│  EventBus (authority) │
│  SVG graph   │                   │  ports: reasoning ·   │
└──────┬───────┘                   │  identity · delegation│
       │ ERC-7715 grant            │  · payment            │
       │ (MetaMask 7702 upgrade)   └─────┬─────────────┬────┘
       ▼                                 │ Venice      │ x402 redeem
   user's EOA  ◀─────── USDC ───────┐    ▼             ▼
   (root authority)                 │  reasoning   ┌─────────────────────┐
                                    │              │ services/capabilities│
   MetaMask x402 facilitator ───────┘              │ Express · @x402 seller│
   (settles redeemDelegations)                     │ real HTTP-402 paywalls│
                                                    └─────────────────────┘
```

- **`shared/`** — canonical domain model + the `AuthorityEvent` protocol (TS, no deps).
- **`orchestrator/`** — authoritative state, event bus, SSE stream, the agent loop, and
  four swappable **ports** (reasoning / identity / delegation / payment), each mock by
  default and real behind its `*_PROVIDER=real` flag.
- **`services/capabilities/`** — the real x402 seller: a metered **Venice AI gateway**
  (`GET /venice/{reasoning,web-search,image}`) gated behind a genuine HTTP-402 paywall priced in USDC on Base Sepolia.
- **`web/`** — connect wallet, request the ERC-7715 grant, launch a mission, and watch
  the authority graph form, spend, and dissolve in real time.

---

## Quick start

```bash
pnpm install
```

### Mock mode (no wallet, no funds — see the graph form)

```bash
pnpm dev:orchestrator   # http://localhost:4000
pnpm dev:web            # http://localhost:3000
```

Open http://localhost:3000, launch a mission, and watch the (mocked) authority graph.
Every port is mock by default, so this runs with zero secrets.

### Real mode (live ERC-7710 + x402 on Base Sepolia)

Run the x402 seller too, and flip the providers on:

```bash
# terminal 3 — the real x402 seller (http://localhost:4402)
pnpm --filter @authorityos/capabilities dev
```

```bash
# orchestrator/.env — real adapters
REASONING_PROVIDER=venice      # real LLM planning (needs VENICE_API_KEY + VENICE_MODEL)
DELEGATION_PROVIDER=real       # real ERC-7710 off-chain signing + chaining
PAYMENT_PROVIDER=real          # real x402 buyer (redeems delegations)
GAS_SPONSOR_KEY=0x...          # funded Base Sepolia EOA that pays 7702 upgrade gas
RPC_URL=https://...            # a private RPC — public round-robin lags just-mined 7702 code
```

The simplest live path is the **single-hop proof**, which collapses a mission to
`root → Manager → one x402 buy → dissolve` (the Manager is the buyer), isolating the
on-chain settle:

```bash
SINGLE_HOP_PROOF=1 pnpm dev:orchestrator
```

> **Human prerequisites** (tracked in [`myTasks.md`](./myTasks.md)): MetaMask **Flask
> 13.9+**, USDC funded on the **user's EOA**, a funded `GAS_SPONSOR_KEY` (Base Sepolia
> ETH only), and a stable `RPC_URL`. These are environment/funding steps, not code.

### Checks

```bash
pnpm typecheck   # all packages
pnpm test        # 253 green — shared 2 · capabilities 33 · orchestrator 163 · web 55
pnpm build       # tsc across the workspace
```

---

## Provider flags

Each port is independently swappable mock ↔ real. Real delegation implies real identity
(they share one keystore).

| Port / surface       | Tech                                   | `*_PROVIDER` flag        |
| -------------------- | -------------------------------------- | ------------------------ |
| Reasoning / planning | Venice AI (structured outputs)         | `REASONING_PROVIDER=venice` |
| Identity             | MetaMask Smart Accounts (7702, keystore) | `IDENTITY_PROVIDER=real` (forced by delegation) |
| Delegation graph     | ERC-7710 via `@metamask/smart-accounts-kit` | `DELEGATION_PROVIDER=real` |
| Capability purchases | x402 (`@metamask/x402` + `@x402/core`) | `PAYMENT_PROVIDER=real`  |
| Single-hop settle    | Manager-as-buyer redemption proof      | `SINGLE_HOP_PROOF=1`     |
| Rogue-agent beat     | Over-cap buy blocked by caveat; fire mid-mission | `ROGUE_BEAT=1`  |

---

## Current state

- ✅ **The org designs itself** — Venice returns an arbitrary org **graph** (specialists
  with `dependsOn` data dependencies, `spawnOnDiscovery` runtime growth, review `gate`s);
  the engine validates it (acyclic, budgets ≤ cap, capabilities allow-listed — with a
  deterministic fallback) and executes it in topological order. A misbehaving model can
  never crash a live mission.
- ✅ **Agents coordinate, not just obey** — every finished specialist sells its work
  product to the Manager, and an agent can **request work from a peer at runtime**
  (a lateral interdependency the plan never anticipated) — each a real agent-to-agent
  x402 settle along the org chart, bounded by the requester's budget-cap caveat. A
  review gate fires any agent that breaches its cap; its authority provably stops working.
- ✅ **The artifact is real and illustrated** — the mission ends with a goal-adaptive
  deliverable (a report, a comic, an illustrated explainer…) Venice composes from the
  actually-purchased payloads + its specialists' deliverables, with generated images
  rendered inline; every claim/panel cites the capability (→ its on-chain settle tx).
- ✅ **Single-hop live x402 settle is green** — browser ERC-7715 grant → orchestrator →
  Manager buys the seller's paywalled capability → EIP-7702 upgrade + Manager→facilitator
  sub-hop → facilitator settles `redeemDelegations`, moving real USDC on Base Sepolia
  (block-explorer-verifiable). The thesis, proven on-chain.
- ✅ **Multi-hop agent graph settles live too** — a Venice-planned specialist's
  redemption chains onto the decoded 7715 root (rooted at the user's EOA), adds a
  leaf→facilitator sub-hop, and upgrades every intermediate agent EOA before its hop is
  redeemed. The full org graph — not just the Manager — now moves real USDC on-chain,
  block-explorer-verifiable. Both the single-hop proof and the multi-agent flow are
  proven end to end.

## What's real vs. what's mocked

Per the project's discipline, the line is drawn explicitly:

- **Real:** the ERC-7715 root grant, ERC-7710 delegation/re-delegation signatures and
  parent-chaining, the off-chain revocation teardown, the EIP-7702 agent upgrades, the
  x402 402-challenge + redemption transport, and the facilitator-settled on-chain USDC
  transfer. Venice planning is a real LLM call.
- **Real (live AI work product):** the seller
  (`services/capabilities/src/venice.ts`) is a metered x402 gateway in front of
  **Venice AI**. A paid call buys genuine Venice output — `reasoning` (a written
  answer), `web-search` (an answer **with cited sources**), or `image` (a generated
  illustration as a base64 data URL). The on-chain settle is real; the gateway then
  bridges that paid request to Venice's off-chain inference billing, spending our
  real Venice credits with our key (which never leaves the server). A failing/hung
  Venice degrades a paid request to a clear `502` envelope — never fabricated output.
- **Real (the artifact):** the mission ends with a goal-adaptive **deliverable** — a
  report, a comic, an illustrated explainer — composed as open-ended `text`/`image`
  blocks. Each agent composes its own deliverable from the payloads it bought + the
  deliverables it received, recursively, up to the Manager's final artifact. Generated
  **Venice images render inline** (cover + per-section), and every claim/panel cites the
  capability ids (→ the x402 settle txs) it came from. The web renders it beside a **cost
  & authority ledger** where every delegation and spend links to BaseScan. Under the mock
  reasoning provider the content is deterministic and labeled `[MOCK]`.
- **Real (agent-to-agent economy):** specialists **sell their work to each other**.
  Each finished specialist lists its work product (its findings + the data it bought)
  on the capability service's marketplace (`POST /agent-products`) behind a real x402
  paywall whose `payTo` is **the selling agent's own address**; the Manager buys every
  product through the same delegated-redemption path (chain still roots at the user's
  EOA, still bounded by the buyer's budget-cap caveat), so each settle moves USDC
  *between agents* along the org chart. The final artifact is assembled from these
  purchased parts; inter-agent settles render as green money-pulses on the org edges
  and as `agent-to-agent` lines in the ledger.
- **Real (runtime interdependencies):** beyond the planned hierarchy, an agent can
  **`request-from-peer`** mid-mission — asking a teammate the Manager never wired it to
  for help it can't produce alone. The peer re-engages, the requester pays it via the
  same inter-agent x402 settle, and a lateral **collaboration edge** forms at runtime
  (rendered as a distinct arc: "↳ asked" → "✓ paid"). It's bounded by the requester's
  budget-cap caveat just like any buy — so even unplanned coordination can't exceed the
  mandate. This is the org wiring _itself_ up, not just executing a static plan.
- **Mocked (default):** every port runs against a deterministic stub until you set its
  `*_PROVIDER=real`. Mocked transactions render a visible "mocked" badge in the UI.

Anything still mocked is flagged in code and in [`STATUS.md`](./STATUS.md).
