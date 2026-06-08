# Day 1 sponsor SDK spikes

Throwaway scripts that confirm each sponsor SDK/key composes against the live
Base Sepolia (84532) testnet. **Not wired into the orchestrator runtime** — they
exist only to de-risk the real port adapters (Days 3–5). They load the repo-root
`.env` (the values from `myTasks.md`).

```bash
pnpm --filter @authorityos/orchestrator spikes          # run all four + summary
pnpm --filter @authorityos/orchestrator spike:delegation # individual
pnpm --filter @authorityos/orchestrator spike:x402
pnpm --filter @authorityos/orchestrator spike:oneshot
pnpm --filter @authorityos/orchestrator spike:venice
```

## Results (2026-06-08)

| Spike | Status | Notes |
|---|---|---|
| **delegation** (ERC-7710 + MetaMask Delegation Toolkit + viem) | ✅ green | Counterfactual Hybrid Smart Account on Base Sepolia; creates a USDC budget-capped delegation (50 USDC cap encoded in the `erc20TransferAmount` caveat) and signs it (ERC-1271). No funds/deploy needed. |
| **x402** (facilitator) | ✅ green | `https://x402.org/facilitator/supported` advertises `exact` scheme on `eip155:84532`. Full buyer "pay a 402" flow needs a paywalled seller — built in Day 5. |
| **oneshot** (1Shot dev-platform) | ✅ green (auth) | OAuth `client_credentials` → bearer token works (key/secret live). Relaying a real tx + receiving a webhook needs a configured contract method + funded escrow wallet in the 1Shot dashboard — Day 3 + a `myTasks.md` step. |
| **venice** | ❌ red | API key authenticates but the account has **no credits** (`HTTP 402: Insufficient USD or Diem balance`). Add credits at https://venice.ai/settings/api. **Blocks Day 4.** |

Three of four SDKs compose against live infra. The only hard blocker is Venice
billing; the two partials (1Shot relay, x402 pay) are not composition failures —
they depend on infra built/configured in later days.
