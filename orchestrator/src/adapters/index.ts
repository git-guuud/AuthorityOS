/**
 * Port bundle assembly + per-port provider selection.
 *
 * Each port is independently swappable mock → real via env, so the real
 * adapters can land one at a time without touching the engine.
 *
 *   REASONING_PROVIDER=venice   real LLM via Venice (sponsor track)
 *   REASONING_PROVIDER=mock     deterministic stub (no API, no cost)
 *   (unset)                     venice if VENICE_API_KEY is set, else mock
 *
 *   IDENTITY_PROVIDER=real      agents are counterfactual Hybrid MetaMask Smart
 *                               Accounts (shared AgentKeystore)
 *   IDENTITY_PROVIDER=mock      deterministic key-less addresses
 *   (unset)                     mock (real on-chain delegation isn't wired yet)
 *
 * Delegation + payment remain mock until the real DelegationPort (ERC-7710 +
 * 1Shot) and x402 buyer land — they'll share the same AgentKeystore (and its
 * public client) as the real IdentityPort so an agent can sign its own
 * sub-delegations/redemptions. See memory: reasoning-provider-plan.
 */

import { createPublicClient, http, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import type { Ports } from "../ports/index.js";
import { createMockPorts } from "./mock/index.js";
import { VeniceReasoningAdapter } from "./reasoning/index.js";
import { AgentKeystore, RealIdentityAdapter } from "./onchain/index.js";

export function createPorts(): Ports {
  const ports = createMockPorts();

  const explicit = (process.env.REASONING_PROVIDER ?? "").toLowerCase();
  const useVenice =
    explicit === "venice" || (explicit !== "mock" && !!process.env.VENICE_API_KEY);

  if (useVenice) {
    ports.reasoning = new VeniceReasoningAdapter();
    console.log("[adapters] reasoning: Venice (real LLM — sponsor track)");
  } else {
    console.log("[adapters] reasoning: MOCK (deterministic stub)");
  }

  if ((process.env.IDENTITY_PROVIDER ?? "").toLowerCase() === "real") {
    // Public client for the chain's RPC — used by the keystore to derive each
    // agent's counterfactual Smart Account address, and shared with the future
    // DelegationPort/PaymentPort (created once here so an agent has one identity).
    const client = createPublicClient({
      chain: baseSepolia,
      transport: http(process.env.RPC_URL),
    }) as PublicClient;
    const keystore = new AgentKeystore(client);
    ports.identity = new RealIdentityAdapter(keystore);
    console.log("[adapters] identity: REAL (counterfactual MetaMask Smart Accounts)");
  } else {
    console.log("[adapters] identity: MOCK (deterministic key-less addresses)");
  }

  return ports;
}
