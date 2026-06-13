# @authorityos/capabilities — x402 paywalled Venice gateway

Real **x402** capabilities agents buy mid-mission. Each catalog entry is gated
behind a genuine HTTP-402 paywall via `@x402/express` + **`@metamask/x402`**
(`exact` scheme, **erc7710 delegated payment**, on Base Sepolia, settled in
USDC). The seller is a metered façade in front of **Venice AI** — three
capabilities behind one paywall:

| Capability | Route | Venice endpoint |
|---|---|---|
| `reasoning` | `GET /venice/reasoning` | `/chat/completions` — a written answer |
| `web-search` | `GET /venice/web-search` | `/chat/completions` + live web search — answer **+ cited sources** |
| `image` | `GET /venice/image` | `/image/generate` — a base64 image data URL |

The buyer passes its prompt in the query string (`?prompt=…`). Both halves are
real: the **on-chain settle** (a delegated, budget-capped USDC payment) *and* the
**work product** (genuine Venice output). The x402 layer meters access; Venice
meters inference — every paid call spends our real Venice credits with our key.

### Gateway resilience (`src/venice.ts`)

- Every Venice call carries an abort timeout (`VENICE_TIMEOUT_MS`, default 30s) —
  a hung Venice connection can't pin a paid request.
- **The key never leaks:** `VENICE_API_KEY` rides only in the outbound
  `Authorization` header — never in a result envelope, never in an error message
  (errors surface only Venice's HTTP status + a snippet of *Venice's* body).
- Pay-then-serve honesty: a unique prompt has no useful cache, so a failing/hung
  Venice degrades a paid request to a clear **502 envelope** (the buyer's paid
  response is non-2xx → a diagnosable error), and an empty prompt is a **400**.

## Payment model — Option A (delegated payment, the thesis)

Buyers pay by **redeeming an ERC-7710 delegation**, not from their own balance.
The seller advertises `extra.assetTransferMethod: "erc7710"` in the 402 challenge,
so the USDC moves from the **root MetaMask Smart Account**, bounded on-chain by
the delegated budget cap. This needs a facilitator that supports erc7710 —
**MetaMask's** (`X402_ERC7710_FACILITATOR_URL`, defaults to MetaMask's Base
Sepolia facilitator), not the plain `x402.org` one.

## Run

```bash
pnpm --filter @authorityos/capabilities dev          # seller on :4402
curl localhost:4402/capabilities                     # public catalog (no paywall)
curl localhost:4402/venice                           # gateway menu (no paywall)
curl -i 'localhost:4402/venice/reasoning?prompt=hi'  # → 402 with PAYMENT-REQUIRED header
```

Config (repo-root `.env`): `CAPABILITIES_PORT` (4402), `CAPABILITIES_PAYTO`
(seller address), `X402_ERC7710_FACILITATOR_URL`, `X402_NETWORK` / `CHAIN_ID`,
`PAYMENT_TOKEN_ADDRESS` (the `$` price resolves to this USDC token), and
`VENICE_API_KEY` / `VENICE_BASE_URL` / `VENICE_{REASONING,WEB_SEARCH,IMAGE}_MODEL`
(the gateway's Venice credentials + per-capability model overrides).

## Agent work-product marketplace (`src/products.ts`)

The agent-to-agent half of the x402 economy: a mission specialist registers its
finished work product here at runtime and the service mounts a **real x402
paywall** in front of it — same machinery as the catalog, but the `payTo` is an
address **the selling agent controls**, so a peer's purchase settles USDC
between agents, along the org chart.

```bash
curl -X POST localhost:4402/agent-products -H 'content-type: application/json' \
  -d '{"name":"Research Agent — findings","priceUsd":"$0.1",
       "payTo":"0x<the selling agent>","content":{"findings":"..."}}'
# → 201 { id, route: "/agent-products/research-agent-findings-1", ... }
curl -i localhost:4402/agent-products/research-agent-findings-1  # → 402, payTo = the agent
```

Registrations are validated (name, `$` price string, address-shaped `payTo`,
content present) and held in-memory — the same demo-scoped durability as the
orchestrator's store.

## Endpoints

| Route | Paywall | Returns |
|---|---|---|
| `GET /capabilities` | none | catalog (3 Venice capabilities: id, name, kind, route, priceUsd, network, payTo) |
| `GET /venice` | none | gateway menu (the three capabilities + example prompts) |
| `GET /health` | none | `{ ok, service, network }` |
| `GET /venice/reasoning?prompt=…` | **402** ($0.05) | Venice reasoning — a written answer (`{ answer }`) |
| `GET /venice/web-search?prompt=…` | **402** ($0.08) | Venice web search — `{ answer, citations[] }` |
| `GET /venice/image?prompt=…` | **402** ($0.10) | Venice image — `{ imageDataUrl, format, imageModel }` |
| `GET /agent-products` | none | marketplace catalog (no content leaked) |
| `POST /agent-products` | none | register a work product → mounts its paywalled route |
| `GET /agent-products/:id` | **402** (listing price) | the work product, paid to the **selling agent's** address |

## What's verified

- ✅ **402-challenge path** (no payment) — tested (`app.test.ts`, offline via a
  stub facilitator) and verified live against the **real MetaMask facilitator**:
  each route's `$` price → its USDC `amount` (`50000`/`80000`/`100000`) on asset
  `0x036CbD…` (our Base Sepolia USDC), `payTo`, `eip155:84532`, and
  `extra.assetTransferMethod: "erc7710"` with MetaMask's facilitator addresses.
- ✅ **Paid happy-path** — proven live (single- and multi-hop): the
  orchestrator's x402 buyer `PaymentPort` redeems a real ERC-7710 chain rooted
  at the user's EOA; the facilitator settles `redeemDelegations` and real USDC
  lands at `payTo`. See `STATUS.md`.
- ✅ **Live Venice output** — probed against the real Venice API: `reasoning`
  (`zai-org-glm-4.7`) returns a written answer, `web-search` returns an answer
  **with 10 citations**, and `image` (`z-image-turbo`) returns a real 768×768
  WebP data URL. `venice.test.ts` covers the reshaping of each, the
  web-search/image switches, the **key never leaking** (envelope + error), the
  abort timeout, and labeled non-2xx failures (fake fetch, offline).
- ✅ **Agent marketplace** — `app.test.ts` covers registration → catalog →
  402 (priced to the agent's `payTo`) → a **full paid round-trip** on the
  dynamically mounted route (verify + settle via a stub facilitator), plus
  validation rejections. Live-probed: a runtime registration against the real
  MetaMask facilitator produced a 402 demanding `100000` USDC to the agent's
  address via `erc7710`.
