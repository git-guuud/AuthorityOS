import { config as loadEnv } from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createCapabilityApp } from "./app.js";

// Load the repo-root .env (single source of truth from myTasks.md).
const here = dirname(fileURLToPath(import.meta.url));
loadEnv({ path: resolve(here, "../../../.env") });

const PORT = Number(process.env.CAPABILITIES_PORT ?? 4402);
const network = process.env.X402_NETWORK ?? `eip155:${process.env.CHAIN_ID ?? "84532"}`;
const facilitatorUrl = process.env.X402_FACILITATOR_URL ?? "https://x402.org/facilitator";

// Seller address payments settle to. Falls back to the demo root account so the
// service still boots before a dedicated revenue wallet is configured.
const payTo =
  process.env.CAPABILITIES_PAYTO ??
  process.env.SELLER_ADDRESS ??
  "0x000000000000000000000000000000000000dEaD";

const app = createCapabilityApp({
  payTo,
  facilitatorUrl,
  network,
  syncFacilitatorOnStart: true,
});

app.listen(PORT, () => {
  console.log(`[capabilities] x402 seller on http://localhost:${PORT} (${network})`);
  console.log(`[capabilities] payTo=${payTo} facilitator=${facilitatorUrl}`);
});
