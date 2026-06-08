/**
 * Real, on-chain port adapters (ERC-7710 + 1Shot). Currently houses the
 * AgentKeystore and the real IdentityPort (Day 3); the real DelegationPort and
 * x402 PaymentPort land here next, sharing the same keystore so an agent can
 * sign its own sub-delegations and redemptions.
 */

export { AgentKeystore } from "./keystore.js";
export { RealIdentityAdapter } from "./identity.js";
