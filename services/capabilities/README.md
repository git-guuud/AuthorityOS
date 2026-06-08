# @authorityos/capabilities — x402 paywalled capability seller

Real **x402** capability services agents buy mid-mission (TODO.md Day 5). Each
catalog entry is gated behind a genuine HTTP-402 paywall via `@x402/express` +
**`@metamask/x402`** (`exact` scheme, **erc7710 delegated payment**, on Base
Sepolia, settled in USDC). The *authority mechanic* (402 challenge → pay →
facilitator verify+settle → resource) is real; the capability *work product* is
canned-but-plausible (design.md allows stubbing the agent work product).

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
| `GET /capabilities/trend-data` | **402** ($0.50) | Premium Trend Data Feed (canned) |
| `GET /capabilities/analytics` | **402** ($0.25) | Market Analytics (canned) |

## What's verified vs blocked

- ✅ **402-challenge path** (no payment) — tested (`app.test.ts`, 7 tests, offline
  via a stub facilitator) and verified live against the **real MetaMask
  facilitator**: `$0.50` → `amount: "500000"` on asset `0x036CbD…` (our Base
  Sepolia USDC), `payTo`, `eip155:84532`, and `extra.assetTransferMethod:
  "erc7710"` with MetaMask's facilitator addresses.
- ⏳ **Paid happy-path** (redeem delegation → settle → 200) needs (a) a real
  on-chain ERC-7710 delegation to redeem (Day 3) and (b) **Base Sepolia USDC in
  the root Smart Account** (`myTasks.md`). Wiring the orchestrator's real x402
  *buyer* `PaymentPort` to this seller is the rest of Day 5.

The seller is **not** wired into the orchestrator runtime yet — it's a standalone
service the buyer-side PaymentPort will call once a delegation + funds exist.
