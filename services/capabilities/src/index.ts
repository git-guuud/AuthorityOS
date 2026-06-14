import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createCapabilityApp } from "./app.js";
import { GATEWAY_BASE, VeniceGateway, VENICE_CAPABILITIES } from "./venice.js";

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

// The Venice gateway behind the paywall. Models default to Venice's current
// default text/image ids (see venice.ts); override via VENICE_*_MODEL. The key
// is read from VENICE_API_KEY and never logged.
const gateway = new VeniceGateway({
  apiKey: process.env.VENICE_API_KEY,
  baseUrl: process.env.VENICE_BASE_URL,
  reasoningModel: process.env.VENICE_REASONING_MODEL,
  webSearchModel: process.env.VENICE_WEB_SEARCH_MODEL,
  imageModel: process.env.VENICE_IMAGE_MODEL,
  timeoutMs: process.env.VENICE_TIMEOUT_MS ? Number(process.env.VENICE_TIMEOUT_MS) : undefined,
  maxTokens: process.env.VENICE_MAX_TOKENS ? Number(process.env.VENICE_MAX_TOKENS) : undefined,
});

const app = createCapabilityApp({
  payTo,
  facilitatorUrl,
  network,
  syncFacilitatorOnStart: true,
  gateway,
});

app.listen(PORT, () => {
  console.log(`[capabilities] x402 Venice gateway on http://localhost:${PORT} (${network})`);
  console.log(`[capabilities] payTo=${payTo} facilitator=${facilitatorUrl}`);
  console.log(
    `[capabilities] catalog at GET /capabilities (${VENICE_CAPABILITIES.length} capabilities):`,
  );
  for (const cap of VENICE_CAPABILITIES) {
    console.log(`[capabilities]   ${cap.priceUsd}  GET ${cap.route}  (${cap.name})`);
  }
  console.log(`[capabilities] menu at GET ${GATEWAY_BASE}`);
  // Honest boot signal: whether a Venice key is present (NEVER the key itself).
  // No warm-up — every Venice call spends real credits, so we never pre-call it.
  console.log(
    gateway.hasKey()
      ? "[capabilities] VENICE_API_KEY loaded — paid calls bridge to Venice inference"
      : "[capabilities] WARNING: no VENICE_API_KEY — paid Venice calls will 502 until it is set",
  );
});
