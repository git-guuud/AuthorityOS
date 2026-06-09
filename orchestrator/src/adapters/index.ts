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
 *   DELEGATION_PROVIDER=real    ERC-7710 delegations signed off-chain (delegate/
 *                               redelegate) + `disableDelegation` revocation
 *                               relayed via 1Shot. IMPLIES real identity (the
 *                               delegator agents must be in the shared keystore).
 *   DELEGATION_PROVIDER=mock    `mocked: true` receipts (no chain / no 1Shot)
 *   (unset)                     mock
 *
 * The real identity + delegation adapters SHARE one AgentKeystore (and its public
 * client), built once here, so an agent signs its own sub-delegations/redemptions
 * with the same Smart Account the engine delegated to. Payment stays mock until
 * the x402 buyer lands. See memory: reasoning-provider-plan, payment-model-option-a.
 */

import { createPublicClient, http, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import type { Address } from "@authorityos/shared";
import type { Ports } from "../ports/index.js";
import { createMockPorts } from "./mock/index.js";
import { VeniceReasoningAdapter } from "./reasoning/index.js";
import {
  AgentKeystore,
  OneShotRelayClient,
  RealDelegationAdapter,
  RealIdentityAdapter,
} from "./onchain/index.js";

// Re-export so the HTTP layer can feature-detect a real (Option A) DelegationPort.
export { isRootDelegationSink } from "./onchain/index.js";
export type { RootDelegationSink } from "./onchain/index.js";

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

  const wantIdentity = (process.env.IDENTITY_PROVIDER ?? "").toLowerCase() === "real";
  const wantDelegation = (process.env.DELEGATION_PROVIDER ?? "").toLowerCase() === "real";

  // The real DelegationPort signs *as* the agents the IdentityPort minted, so it
  // needs the same keystore — real delegation implies real identity.
  if (wantIdentity || wantDelegation) {
    // Public client for the chain's RPC — used by the keystore to derive each
    // agent's counterfactual Smart Account address. Built once and shared so an
    // agent has exactly one identity across the identity + delegation ports.
    const client = createPublicClient({
      chain: baseSepolia,
      transport: http(process.env.RPC_URL),
    }) as PublicClient;
    const keystore = new AgentKeystore(client);
    ports.identity = new RealIdentityAdapter(keystore);
    console.log("[adapters] identity: REAL (counterfactual MetaMask Smart Accounts)");

    if (wantDelegation) {
      const relay = new OneShotRelayClient({
        apiKey: process.env.ONESHOT_API_KEY ?? "",
        apiSecret: process.env.ONESHOT_API_SECRET ?? "",
        baseUrl: process.env.ONESHOT_BASE_URL ?? "https://api.1shotapi.com/v0",
      });
      ports.delegation = new RealDelegationAdapter(keystore, relay, {
        chainId: Number(process.env.CHAIN_ID ?? 84532),
        tokenAddress: (process.env.PAYMENT_TOKEN_ADDRESS ?? "") as Address,
        delegationMethodId: process.env.ONESHOT_DELEGATION_METHOD_ID ?? "",
      });
      console.log(
        "[adapters] delegation: REAL (ERC-7710 off-chain sign + 1Shot revoke relay)",
      );
    } else {
      console.log("[adapters] delegation: MOCK (no chain / no 1Shot)");
    }
  } else {
    console.log("[adapters] identity: MOCK (deterministic key-less addresses)");
    console.log("[adapters] delegation: MOCK (no chain / no 1Shot)");
  }

  return ports;
}
