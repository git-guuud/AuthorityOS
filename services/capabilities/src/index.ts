import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
} from "@x402/core/server";
import { createCapabilityApp } from "./app.js";

/**
 * TEMPORARY DIAGNOSTIC wrapper — logs the facilitator's verify/settle inputs and
 * (crucially) its structured rejection reason, which the bare 402 the buyer sees
 * hides. Remove once the live erc7710 settle is understood.
 */
function loggingFacilitator(inner: FacilitatorClient): FacilitatorClient {
  return {
    async getSupported() {
      return inner.getSupported();
    },
    async verify(payload, requirements) {
      const res = await inner.verify(payload, requirements);
      console.log("[facilitator.verify] payload:", JSON.stringify(payload));
      console.log("[facilitator.verify] requirements:", JSON.stringify(requirements));
      console.log("[facilitator.verify] RESULT:", JSON.stringify(res));
      return res;
    },
    async settle(payload, requirements) {
      try {
        const res = await inner.settle(payload, requirements);
        console.log("[facilitator.settle] RESULT:", JSON.stringify(res));
        return res;
      } catch (e) {
        console.log("[facilitator.settle] THREW:", e instanceof Error ? e.message : e);
        throw e;
      }
    },
  };
}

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

const app = createCapabilityApp({
  payTo,
  facilitatorUrl,
  network,
  syncFacilitatorOnStart: true,
  facilitatorClient: loggingFacilitator(
    new HTTPFacilitatorClient({ url: facilitatorUrl }),
  ),
});

app.listen(PORT, () => {
  console.log(`[capabilities] x402 seller on http://localhost:${PORT} (${network})`);
  console.log(`[capabilities] payTo=${payTo} facilitator=${facilitatorUrl}`);
});
