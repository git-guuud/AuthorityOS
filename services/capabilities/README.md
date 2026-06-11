# @authorityos/capabilities — x402 paywalled capability seller

Real **x402** capability services agents buy mid-mission (TODO.md Day 5). Each
catalog entry is gated behind a genuine HTTP-402 paywall via `@x402/express` +
**`@metamask/x402`** (`exact` scheme, **erc7710 delegated payment**, on Base
Sepolia, settled in USDC). Both the *authority mechanic* (402 challenge → pay →
facilitator verify+settle → resource) and the *work product* are real: each paid
route proxies a **live, free, keyless public API** at request time —
CoinGecko (`/coins/markets`) for the trend feed, DefiLlama (`/v2/chains` +
`/v2/historicalChainTvl`) for the analytics — so a paid request returns numbers
that change with the actual market.

### Live-data resilience (`src/live.ts`)

- Every upstream call carries an abort timeout
  (`CAPABILITIES_UPSTREAM_TIMEOUT_MS`, default 8s).
- Responses younger than `CAPABILITIES_CACHE_TTL_MS` (default 60s) are served
  from cache — this absorbs CoinGecko's free-tier rate limit (~10 req/min)
  across rehearsal runs.
- If an upstream fails, the route serves the **last good snapshot explicitly
  labeled `stale: true`** instead of breaking a paid request; the boot script
  warms the cache so that fallback exists before the first sale. Only an
  upstream that has *never* answered yields a 502.

## Payment model — Option A (delegated payment, the thesis)

Buyers pay by **redeeming an ERC-7710 delegation**, not from their own balance.
The seller advertises `extra.assetTransferMethod: "erc7710"` in the 402 challenge,
so the USDC moves from the **root MetaMask Smart Account**, bounded on-chain by
the delegated budget cap. This needs a facilitator that supports erc7710 —
**MetaMask's** (`X402_ERC7710_FACILITATOR_URL`, defaults to MetaMask's Base
Sepolia facilitator), not the plain `x402.org` one.

## Run

```bash
pnpm --filter @authorityos/capabilities dev     # seller on :4402
curl localhost:4402/capabilities                # public catalog (no paywall)
curl -i localhost:4402/capabilities/trend-data  # → 402 with PAYMENT-REQUIRED header
```

Config (repo-root `.env`): `CAPABILITIES_PORT` (4402), `CAPABILITIES_PAYTO`
(seller address), `X402_FACILITATOR_URL`, `X402_NETWORK` / `CHAIN_ID`,
`PAYMENT_TOKEN_ADDRESS` (the `$` price resolves to this USDC token).

## Endpoints

| Route | Paywall | Returns |
|---|---|---|
| `GET /capabilities` | none | catalog (id, name, route, priceUsd, network, payTo) |
| `GET /health` | none | `{ ok, service, network }` |
| `GET /capabilities/trend-data` | **402** ($0.50) | Premium Trend Data Feed — live top-asset prices + 24h/7d momentum (CoinGecko) |
| `GET /capabilities/analytics` | **402** ($0.25) | Market Analytics — live total DeFi TVL, 30d/1y growth, top chains (DefiLlama) |

## What's verified

- ✅ **402-challenge path** (no payment) — tested (`app.test.ts`, offline via a
  stub facilitator) and verified live against the **real MetaMask facilitator**:
  `$0.50` → `amount: "500000"` on asset `0x036CbD…` (our Base Sepolia USDC),
  `payTo`, `eip155:84532`, and `extra.assetTransferMethod: "erc7710"` with
  MetaMask's facilitator addresses.
- ✅ **Paid happy-path** — proven live (single- and multi-hop): the
  orchestrator's x402 buyer `PaymentPort` redeems a real ERC-7710 chain rooted
  at the user's EOA; the facilitator settles `redeemDelegations` and real USDC
  lands at `payTo`. See `STATUS.md`.
- ✅ **Live work product** — `live.test.ts` covers the upstream reshaping,
  fresh-TTL caching, timeout, and the labeled stale fallback (fake fetch,
  offline).
