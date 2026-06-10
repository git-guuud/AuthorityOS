/**
 * DelegationPort — the heart of AuthorityOS: ERC-7710 authority flow.
 *
 *   - delegate    root/manager grants scoped authority to a child agent.
 *   - redelegate  an agent grants a SUBSET of its own authority to a sub-agent
 *                 (the Trend Specialist case). Same shape; distinct tx kind.
 *   - revoke      tear a delegation down; the engine reclaims the unspent budget.
 *
 * Budget caps and scope are encoded as ERC-7710 caveats (not just app checks).
 * The real adapter signs the delegation off-chain (EIP-712/ERC-1271) and revokes
 * by discarding the signed grant off-chain; the mock returns a `mocked: true`
 * receipt.
 */

import type { Address, Caveat, Delegation, TokenAmount } from "@authorityos/shared";
import type { TxReceipt } from "./types.js";

export interface DelegateParams {
  missionId: string;
  /** On-chain identity of the delegator (parent). */
  fromAddress: Address;
  /** On-chain identity of the delegate (child), from IdentityPort. */
  toAddress: Address;
  /** Budget ceiling to encode as a caveat. */
  budgetCap: TokenAmount;
  caveats: Caveat[];
}

export interface DelegationReceipt {
  /** Off-chain ERC-7710 delegation reference / signature digest. */
  delegationRef: string;
  /** The relayed creation transaction. */
  tx: TxReceipt;
}

export interface RevokeParams {
  missionId: string;
  delegation: Delegation;
}

export interface DelegationPort {
  /** Parent grants scoped authority to a child (tx kind `delegation`). */
  delegate(params: DelegateParams): Promise<DelegationReceipt>;
  /** An agent grants a subset of its authority to a sub-agent (`redelegation`). */
  redelegate(params: DelegateParams): Promise<DelegationReceipt>;
  /** Tear down a delegation on-chain (`revocation`). */
  revoke(params: RevokeParams): Promise<TxReceipt>;
}
