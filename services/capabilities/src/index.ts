import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createCapabilityApp } from "./app.js";
import { CoinGeckoProxy, PROXY_BASE, PROXY_DATASETS } from "./live.js";

// Load the repo-root .env (single source of truth from myTasks.md).
const here = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: resolve(here, "../../../.env") });

const PORT = Number(process.env.CAPABILITIES_PORT ?? 4402);
const network = process.env.X402_NETWORK ?? `eip155:${process.env.CHAIN_ID ?? "84532"}`;

// Option A (delegated payment) needs a facilitator that advertises erc7710
// support — MetaMask's, not the plain x402.org one. Prefer an explicit
// X402_ERC7710_FACILITATOR_URL; fall back to MetaMask's Base Sepolia facilitator.
const METAMASK_BASE_SEPOLIA_FACILITATOR =
  "https://tx-sentinel-base-sepolia.api.cx.metamask.io/platform/v2/x402";
const facilitatorUrl =
  process.env.X402_ERC7710_FACILITATOR_URL ?? METAMASK_BASE_SEPOLIA_FACILITATOR;

// Seller address payments settle to. Falls back to a burn address so the service
// still boots before a dedicated revenue wallet is configured. Use `||` + trim
// (not `??`) so a BLANK env var (`CAPABILITIES_PAYTO=` from the template) falls
// through to the default — an empty payTo makes the facilitator reject the
// payment with `invalid_exact_evm_payload / invalid payTo`.
const payTo =
  process.env.CAPABILITIES_PAYTO?.trim() ||
  process.env.SELLER_ADDRESS?.trim() ||
  "0x000000000000000000000000000000000000dEaD";

// The live CoinGecko proxy behind the paywall. CoinGecko's free tier is keyless
// but rate-limited; a Demo key (x-cg-demo-api-key) raises the limit.
const proxy = new CoinGeckoProxy({
  timeoutMs: Number(process.env.CAPABILITIES_UPSTREAM_TIMEOUT_MS ?? 8_000),
  freshTtlMs: Number(process.env.CAPABILITIES_CACHE_TTL_MS ?? 60_000),
  apiKey: process.env.COINGECKO_API_KEY,
  apiKeyHeader: process.env.COINGECKO_API_KEY_HEADER,
  maxRetries: process.env.CAPABILITIES_MAX_RETRIES
    ? Number(process.env.CAPABILITIES_MAX_RETRIES)
    : undefined,
});

const app = createCapabilityApp({
  payTo,
  facilitatorUrl,
  network,
  syncFacilitatorOnStart: true,
  proxy,
  // Defaults to a real HTTPFacilitatorClient({ url: facilitatorUrl }); the live
  // erc7710 settle (single- and multi-hop) is proven, so the temporary
  // verify/settle logging wrapper that lived here has been removed.
});

app.listen(PORT, () => {
  console.log(`[capabilities] x402 CoinGecko proxy on http://localhost:${PORT} (${network})`);
  console.log(`[capabilities] payTo=${payTo} facilitator=${facilitatorUrl}`);
  console.log(
    `[capabilities] proxy menu at GET ${PROXY_BASE} (${PROXY_DATASETS.length} datasets)`,
  );
  // Warm one representative path so a stale-fallback exists before the first
  // paid request — an upstream outage then degrades, never 502s.
  void proxy
    .fetchDataset(
      "coins/markets",
      "vs_currency=usd&order=market_cap_desc&per_page=10&price_change_percentage=24h,7d",
    )
    .then(() => console.log("[capabilities] live CoinGecko data warmed: coins/markets"))
    .catch((err) =>
      console.warn("[capabilities] live data warm-up failed:", err?.message ?? err),
    );
});
