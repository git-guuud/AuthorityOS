/**
 * REAL IdentityPort — mints a genuine agent identity via the shared
 * {@link AgentKeystore}, instead of the mock's key-less address. The agent is a
 * counterfactual Hybrid MetaMask Smart Account (a DeleGator), NOT an EOA: the
 * redelegation spike showed a delegate that redelegates must validate its
 * signature via ERC-1271, which needs contract code. The keystore retains the
 * Smart Account so the real DelegationPort can later sign *as* this agent when
 * redelegating.
 *
 * The agent's `address` is the Smart Account's counterfactual address — usable
 * as a delegation `to`/`from` with no deployment or funds (Option A keeps USDC
 * in the root Smart Account; the SA deploys lazily at first redemption).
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
