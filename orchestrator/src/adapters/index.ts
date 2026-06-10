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
 *                               redelegate) + off-chain revocation teardown.
 *                               IMPLIES real identity (the delegator agents must
 *                               be in the shared keystore).
 *   DELEGATION_PROVIDER=mock    `mocked: true` receipts (no chain)
 *   (unset)                     mock
 *
 *   PAYMENT_PROVIDER=real       x402 buyer that pays paywalled capabilities by
 *                               redeeming the agent's ERC-7710 delegation (Option
 *                               A). IMPLIES real delegation (it redeems the
 *                               delegations that port holds) ⇒ real identity.
 *   PAYMENT_PROVIDER=mock       canned payload + `mocked: true` payment tx
 *   (unset)                     mock
 *
 * The real identity + delegation adapters SHARE one AgentKeystore (and its public
 * client), built once here, so an agent signs its own sub-delegations/redemptions
 * with the same Smart Account the engine delegated to. The real PaymentPort reuses
 * the same DelegationPort instance as its redemption source. See memory:
 * reasoning-provider-plan, payment-model-option-a.
 */

import { createPublicClient, http, type Hex, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import type { Address } from "@authorityos/shared";
import type { Ports } from "../ports/index.js";
import { createMockPorts } from "./mock/index.js";
import { VeniceReasoningAdapter } from "./reasoning/index.js";
import {
  AgentKeystore,
  RealDelegationAdapter,
  RealIdentityAdapter,
  RealPaymentAdapter,
  ViemUpgradeSponsor,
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
  const wantPayment = (process.env.PAYMENT_PROVIDER ?? "").toLowerCase() === "real";

  // Dependency chain: the real x402 buyer redeems the agents' real delegations,
  // and the real DelegationPort signs *as* the agents the IdentityPort minted.
  // So real payment ⇒ real delegation ⇒ real identity (one shared keystore).
  const needDelegation = wantDelegation || wantPayment;
  if (wantIdentity || needDelegation) {
    // Public client for the chain's RPC — used by the keystore to derive each
    // agent's counterfactual Smart Account address. Built once and shared so an
    // agent has exactly one identity across the identity + delegation ports.
    const client = createPublicClient({
      chain: baseSepolia,
      transport: http(process.env.RPC_URL),
    }) as PublicClient;
    // Optional gas sponsor for the agents' EIP-7702 upgrades (a funded EOA that
    // pays the type-4 tx gas so agent keys stay fund-free — Option A). Built only
    // when GAS_SPONSOR_KEY is set; without it the keystore's `ensureUpgraded` is a
    // warned no-op and a LIVE x402 settle is blocked on funding (myTasks.md).
    const sponsorKey = process.env.GAS_SPONSOR_KEY;
    const sponsor = sponsorKey
      ? new ViemUpgradeSponsor(sponsorKey as Hex, baseSepolia, client, process.env.RPC_URL)
      : undefined;
    const keystore = new AgentKeystore(client, undefined, sponsor);
    if (sponsor) {
      console.log(`[adapters] 7702 gas sponsor: ${sponsor.address} (pays upgrade gas)`);
    } else {
      console.log(
        "[adapters] 7702 gas sponsor: NONE (set GAS_SPONSOR_KEY) — agent upgrades skipped; " +
          "a live x402 settle reverts until funded (myTasks.md)",
      );
    }
    ports.identity = new RealIdentityAdapter(keystore);
    console.log("[adapters] identity: REAL (EIP-7702 MetaMask Smart Accounts)");

    const chainId = Number(process.env.CHAIN_ID ?? 84532);
    if (needDelegation) {
      const delegation = new RealDelegationAdapter(keystore, {
        chainId,
        tokenAddress: (process.env.PAYMENT_TOKEN_ADDRESS ?? "") as Address,
      });
      ports.delegation = delegation;
      console.log(
        "[adapters] delegation: REAL (ERC-7710 off-chain sign + off-chain revoke)",
      );

      if (wantPayment) {
        // The real x402 buyer redeems the agents' ERC-7710 delegations (Option A),
        // so the DelegationPort doubles as its RedemptionProvider — they must be
        // the same instance (it holds the signed delegations to redeem).
        ports.payment = new RealPaymentAdapter(delegation, {
          network: process.env.X402_NETWORK ?? `eip155:${chainId}`,
          explorerTxBaseUrl:
            process.env.EXPLORER_TX_BASE_URL ?? "https://sepolia.basescan.org/tx/",
        });
        console.log(
          "[adapters] payment: REAL (x402 buyer — ERC-7710 delegated settlement)",
        );
      } else {
        console.log("[adapters] payment: MOCK (no x402 settlement)");
      }
    } else {
      console.log("[adapters] delegation: MOCK (no chain)");
      console.log("[adapters] payment: MOCK (no x402 settlement)");
    }
  } else {
    console.log("[adapters] identity: MOCK (deterministic key-less addresses)");
    console.log("[adapters] delegation: MOCK (no chain)");
    console.log("[adapters] payment: MOCK (no x402 settlement)");
  }

  return ports;
}
