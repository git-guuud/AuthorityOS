# Day 1 sponsor SDK spikes

Throwaway scripts that confirm each sponsor SDK/key composes against the live
Base Sepolia (84532) testnet. **Not wired into the orchestrator runtime** — they
exist only to de-risk the real port adapters (Days 3–5). They load the repo-root
`.env` (the values from `myTasks.md`).

```bash
pnpm --filter @authorityos/orchestrator spikes          # run all three + summary
pnpm --filter @authorityos/orchestrator spike:delegation # individual
pnpm --filter @authorityos/orchestrator spike:x402
pnpm --filter @authorityos/orchestrator spike:venice
```

## Results (2026-06-08)

| Spike | Status | Notes |
|---|---|---|
| **delegation** (ERC-7710 + MetaMask Delegation Toolkit + viem) | ✅ green | Counterfactual Hybrid Smart Account on Base Sepolia; creates a USDC budget-capped delegation (50 USDC cap encoded in the `erc20TransferAmount` caveat) and signs it (ERC-1271). No funds/deploy needed. |
| **x402** (facilitator) | ✅ green | `https://x402.org/facilitator/supported` advertises `exact` scheme on `eip155:84532`. Full buyer "pay a 402" flow needs a paywalled seller — built in Day 5. |
| **venice** | ❌ red | API key authenticates but the account has **no credits** (`HTTP 402: Insufficient USD or Diem balance`). Add credits at https://venice.ai/settings/api. **Blocks Day 4.** |

All three SDKs compose against live infra. The only hard blocker was Venice
billing (since resolved); the x402 pay partial is not a composition failure — it
depends on the paywalled seller built in Day 5.

> **Note (2026-06-10):** the 1Shot relayer spike was removed when the 1Shot
> sponsor track was dropped. ERC-7710 delegation creation/redelegation/revocation
> are all off-chain in this design, and the only on-chain action — the redemption
> that moves USDC — is settled by the x402 facilitator, leaving 1Shot with no
> load-bearing role. See `STATUS.md`.
