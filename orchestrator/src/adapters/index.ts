/**
 * Port bundle assembly + per-port provider selection.
 *
 * Each port is independently swappable mock → real via env, so the real
 * adapters can land one at a time without touching the engine.
 *
 *   REASONING_PROVIDER=claude   real LLM via Anthropic credits (Day 4 dev)
 *   REASONING_PROVIDER=mock     deterministic stub
 *   (unset)                     claude if ANTHROPIC_API_KEY is set, else mock
 *
 *   IDENTITY_PROVIDER=real      real secp256k1 agent keys (shared AgentKeystore)
 *   IDENTITY_PROVIDER=mock      deterministic key-less addresses
 *   (unset)                     mock (real on-chain delegation isn't wired yet)
 *
 * Delegation + payment remain mock until the real DelegationPort (ERC-7710 +
 * 1Shot) and x402 buyer land — they'll share the same AgentKeystore as the real
 * IdentityPort so an agent can sign its own sub-delegations/redemptions.
 */

import type { Ports } from "../ports/index.js";
import { createMockPorts } from "./mock/index.js";
import { ClaudeReasoningAdapter } from "./claude/index.js";
import { AgentKeystore, RealIdentityAdapter } from "./onchain/index.js";

export function createPorts(): Ports {
  const ports = createMockPorts();

  const reasoningProvider = (process.env.REASONING_PROVIDER ?? "").toLowerCase();
  const useClaude =
    reasoningProvider === "claude" ||
    (reasoningProvider === "" && !!process.env.ANTHROPIC_API_KEY);

  if (useClaude) {
    ports.reasoning = new ClaudeReasoningAdapter();
    console.log("[adapters] reasoning: Claude (real LLM via Anthropic credits)");
  } else {
    console.log("[adapters] reasoning: MOCK (deterministic stub)");
  }

  // Shared keystore — the real DelegationPort/PaymentPort will read from this
  // same instance to sign as an agent, so it's created once here.
  const keystore = new AgentKeystore();

  if ((process.env.IDENTITY_PROVIDER ?? "").toLowerCase() === "real") {
    ports.identity = new RealIdentityAdapter(keystore);
    console.log("[adapters] identity: REAL (deterministic secp256k1 agent keys)");
  } else {
    console.log("[adapters] identity: MOCK (deterministic key-less addresses)");
  }

  return ports;
}
