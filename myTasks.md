# My Tasks (human-only — things Claude can't do)

These block coding tasks. Each maps to a step in TODO.md. Fill the corresponding
values into `.env` files (see `.env.example`, `orchestrator/.env.example`,
`web/.env.local.example`). **Never commit real secrets.**

## 🔴 Blocking Day 0 / Day 1 (do these first)

- [ ] **Confirm the target testnet.** Pick one chain supported simultaneously by
  MetaMask Smart Accounts + 1Shot relayer + x402 settlement, with a USDC-like
  token. Current placeholder assumes **Base Sepolia (chainId 84532)**. If it
  changes, tell me so I can update `web/lib/wagmi.ts` and the env defaults.
- [ ] **RPC endpoint** for that testnet → `RPC_URL` (Alchemy/Infura/public).
- [ ] **Testnet funds**: native gas + testnet USDC to the demo wallet (faucets).

## 🟠 Sponsor API keys / accounts

- [ ] **Venice AI** API key → `VENICE_API_KEY` (+ confirm `VENICE_MODEL`).
- [ ] **1Shot Relayer**: account, API key/secret, base URL, and a webhook
  signing secret → `ONESHOT_API_KEY`, `ONESHOT_API_SECRET`, `ONESHOT_BASE_URL`,
  `ONESHOT_WEBHOOK_SECRET`. Also note the public URL 1Shot should POST webhooks
  to (we'll likely need a tunnel like ngrok in dev).
- [ ] **x402**: facilitator URL + the payment token address →
  `X402_FACILITATOR_URL`, `PAYMENT_TOKEN_ADDRESS`.
- [ ] **MetaMask**: a browser wallet able to upgrade to a Smart Account on the
  chosen testnet (Delegation Toolkit support).

## 🟡 Optional / later

- [ ] **WalletConnect project id** → `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID`
  (only if we add WalletConnect; injected MetaMask works without it).

---

When these are filled in, the Day 1 SDK spikes (Venice / Delegation Toolkit /
1Shot / x402) can run for real. Until then the orchestrator runs a clearly
MOCKED mission lifecycle so the UI and event pipeline are exercisable.
