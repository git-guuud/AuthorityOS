/**
 * IdentityPort — mints the on-chain identity a new agent acts as.
 *
 * Creating an agent is two steps: (1) give it a key/account it controls, then
 * (2) delegate authority to that account via {@link DelegationPort}. This port
 * is step 1. The real adapter (Day 3) generates an agent key (and, if needed, a
 * Smart Account); the mock returns a throwaway random address.
 */

import type { Address } from "@authorityos/shared";

export interface AgentIdentity {
  /** The account this agent signs/acts as — the delegate in ERC-7710 terms. */
  address: Address;
}

export interface IdentityPort {
  createAgentIdentity(): Promise<AgentIdentity>;
}
