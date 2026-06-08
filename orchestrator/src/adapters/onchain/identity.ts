/**
 * REAL IdentityPort — mints a genuine secp256k1 agent account (the ERC-7710
 * delegate) via the shared {@link AgentKeystore}, instead of the mock's
 * key-less address. The keystore retains the private key so the real
 * DelegationPort can later sign *as* this agent when redelegating.
 *
 * Unlike a Smart Account, an agent delegate is a plain EOA here — it only needs
 * to receive a delegation and sign sub-delegations; it never holds funds
 * (Option A keeps USDC in the root Smart Account).
 */

import type { Address } from "@authorityos/shared";
import type { AgentIdentity, IdentityPort } from "../../ports/index.js";
import type { AgentKeystore } from "./keystore.js";

export class RealIdentityAdapter implements IdentityPort {
  constructor(private readonly keystore: AgentKeystore) {}

  async createAgentIdentity(): Promise<AgentIdentity> {
    const account = this.keystore.create();
    return { address: account.address as Address };
  }
}
