/**
 * Real, on-chain port adapters (ERC-7710 + 1Shot). Houses the AgentKeystore, the
 * real IdentityPort, and the real DelegationPort (Day 3) — all sharing the same
 * keystore so an agent can sign its own sub-delegations and redemptions. The
 * x402 PaymentPort lands here next.
 */

export { AgentKeystore } from "./keystore.js";
export { RealIdentityAdapter } from "./identity.js";
export { RealDelegationAdapter } from "./delegation.js";
export type { RealDelegationConfig } from "./delegation.js";
export { OneShotRelayClient } from "./oneshot.js";
