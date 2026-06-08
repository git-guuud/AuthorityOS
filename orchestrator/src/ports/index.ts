/**
 * AuthorityOS orchestration ports (hexagonal architecture).
 *
 * The engine depends ONLY on these interfaces. Each port has a clearly-marked
 * mock adapter today (`../adapters/mock`) and a real sponsor-backed adapter
 * later (Venice / 1Shot+ERC-7710 / x402). Swapping mock → real never touches
 * the engine.
 */

export * from "./types.js";
export * from "./reasoning.js";
export * from "./identity.js";
export * from "./delegation.js";
export * from "./payment.js";

import type { ReasoningPort } from "./reasoning.js";
import type { IdentityPort } from "./identity.js";
import type { DelegationPort } from "./delegation.js";
import type { PaymentPort } from "./payment.js";

/** The full set of capability ports the engine is wired with. */
export interface Ports {
  reasoning: ReasoningPort;
  identity: IdentityPort;
  delegation: DelegationPort;
  payment: PaymentPort;
}
