# @authorityos/capabilities — x402 paywalled capability seller

Real **x402** capability services agents buy mid-mission (TODO.md Day 5). Each
catalog entry is gated behind a genuine HTTP-402 paywall via `@x402/express` +
`@x402/evm` (`exact` scheme on Base Sepolia, settled in USDC). The *authority
mechanic* (402 challenge → pay → facilitator verify+settle → resource) is real;
the capability *work product* is canned-but-plausible (design.md allows stubbing
the agent work product).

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
| `GET /capabilities/trend-data` | **402** ($0.50) | Premium Trend Data Feed (canned) |
| `GET /capabilities/analytics` | **402** ($0.25) | Market Analytics (canned) |

## What's verified vs blocked

- ✅ **402-challenge path** (no payment) — tested (`app.test.ts`, 6 tests, offline
  via a stub facilitator) and verified live against the real `x402.org`
  facilitator: a `$0.50` price resolves to `amount: "500000"` on asset
  `0x036CbD…` (our configured Base Sepolia USDC), `payTo` + `eip155:84532`.
- ⏳ **Paid happy-path** (valid payment → 200 + settlement) needs a funded buyer
  wallet (testnet USDC) — a `myTasks.md` item. Wiring the orchestrator's real
  x402 *buyer* `PaymentPort` to this seller is the rest of Day 5.

The seller is **not** wired into the orchestrator runtime yet — it's a standalone
service the buyer-side PaymentPort will call once funded.
