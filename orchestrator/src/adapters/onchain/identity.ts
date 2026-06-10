/**
 * REAL IdentityPort — mints a genuine agent identity via the shared
 * {@link AgentKeystore}, instead of the mock's key-less address. The agent is an
 * `Implementation.Stateless7702` MetaMask Smart Account (a DeleGator over the
 * agent's EOA), NOT a bare EOA: the redelegation spike showed a delegate that
 * redelegates must validate its signature via ERC-1271, which needs contract code
 * — provided by the EIP-7702 upgrade (keystore.ensureUpgraded) before a hop is
 * redeemed. The keystore retains the account so the real DelegationPort can sign
 * *as* this agent when redelegating.
 *
 * The agent's `address` IS its EOA address (7702 upgrades in place — no
 * counterfactual address), usable as a delegation `to`/`from` with no funds
 * (Option A keeps USDC in the root account; a separate sponsor pays the upgrade gas).
 */

import type { Address } from "@authorityos/shared";
import type { AgentIdentity, IdentityPort } from "../../ports/index.js";
import type { AgentKeystore } from "./keystore.js";

export class RealIdentityAdapter implements IdentityPort {
  constructor(private readonly keystore: AgentKeystore) {}

  async createAgentIdentity(): Promise<AgentIdentity> {
    const account = await this.keystore.create();
    return { address: account.address as Address };
  }
}
