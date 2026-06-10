/**
 * Real, on-chain port adapters (ERC-7710 + x402). Houses the AgentKeystore, the
 * real IdentityPort, the real DelegationPort, and the real x402 PaymentPort — all
 * sharing the same keystore so an agent can sign its own sub-delegations and
 * redemptions.
 */

export { AgentKeystore } from "./keystore.js";
export type { UpgradeSponsor, UpgradeResult } from "./keystore.js";
export { ViemUpgradeSponsor } from "./sponsor.js";
export { RealIdentityAdapter } from "./identity.js";
export { RealDelegationAdapter, isRootDelegationSink } from "./delegation.js";
export type { RealDelegationConfig, RootDelegationSink } from "./delegation.js";
export { RealPaymentAdapter, isRedemptionProvider } from "./payment.js";
export type {
  RealPaymentConfig,
  RedemptionProvider,
  RedemptionContext,
  DelegationRedemption,
} from "./payment.js";
