/**
 * REAL DelegationPort — ERC-7710 authority flow backed by the shared
 * {@link AgentKeystore} (the agents' Smart Accounts) and 1Shot for gasless relay.
 *
 * Two distinct on-chain realities, per the design:
 *
 *   delegate / redelegate — CREATION IS OFF-CHAIN. An ERC-7710 delegation is an
 *     EIP-712 message; granting authority is just signing it (ERC-1271, via the
 *     delegator Smart Account). No tx, no gas, no funds — the same mechanic the
 *     Day-1 `spike:delegation` / `spike:redelegation` proved. We sign as the
 *     delegator SA the keystore controls, retain the signed delegation (so
 *     `revoke` can rebuild it), and return a REAL but hash-less receipt.
 *
 *     The one exception is the ROOT → Manager edge: its delegator is the user's
 *     MetaMask Smart Account, signable only in the browser. That's a decided,
 *     separate task (Option A — the UI pre-signs and posts it). Until it lands,
 *     this adapter cannot sign as the root, so it returns a clearly-MOCKED
 *     receipt for any delegator it doesn't control — keeping every server-signable
 *     edge real and honestly flagging the single browser edge.
 *
 *   revoke — ON-CHAIN. Tearing a delegation down calls `disableDelegation` on the
 *     DelegationManager, relayed gaslessly through the 1Shot endpoint
 *     (`ONESHOT_DELEGATION_METHOD_ID`). We return a `submitted` receipt carrying
 *     the 1Shot execution id as `relayerRef`; the webhook receiver flips it to
 *     `confirmed` when the relayer reports back.
 *
 * Each delegation is signed as an independent ROOT_AUTHORITY-rooted grant (the
 * `spike:delegation` shape). True parent-chaining (`authority = hash(parent)`,
 * the `spike:redelegation` shape) needs the parent's signed delegation threaded
 * through the port interface — a follow-up enhancement; it does not change that
 * each signature here is a real ERC-7710 delegation.
 */

import { keccak256, type Hex, type Address as ViemAddress } from "viem";
import {
  createDelegation,
  getDeleGatorEnvironment,
  contracts,
  type DeleGatorEnvironment,
  type Delegation as ToolkitDelegation,
} from "@metamask/delegation-toolkit";
import type { Address } from "@authorityos/shared";
import type {
  DelegateParams,
  DelegationPort,
  DelegationReceipt,
  RevokeParams,
  TxReceipt,
} from "../../ports/index.js";
import type { AgentKeystore } from "./keystore.js";
import type { OneShotRelayClient } from "./oneshot.js";

/** A signed ERC-7710 delegation (the toolkit struct + its ERC-1271 signature). */
type SignedDelegation = ToolkitDelegation & { signature: Hex };

export interface RealDelegationConfig {
  /** EVM chain id (Base Sepolia 84532) — selects the DeleGator environment. */
  chainId: number;
  /** ERC-20 the budget cap is denominated in (USDC). */
  tokenAddress: Address;
  /** 1Shot Transaction-endpoint id for `disableDelegation` (revocation relay). */
  delegationMethodId: string;
}

export class RealDelegationAdapter implements DelegationPort {
  private readonly environment: DeleGatorEnvironment;
  /** delegationRef → the signed delegation, so `revoke` can rebuild the struct. */
  private readonly signed = new Map<string, SignedDelegation>();

  constructor(
    private readonly keystore: AgentKeystore,
    private readonly relay: OneShotRelayClient,
    private readonly config: RealDelegationConfig,
  ) {
    this.environment = getDeleGatorEnvironment(config.chainId);
  }

  /** Parent grants scoped authority to a child (off-chain ERC-7710 signature). */
  async delegate(params: DelegateParams): Promise<DelegationReceipt> {
    return this.sign(params, "delegation");
  }

  /** An agent grants a subset of its authority to a sub-agent (same mechanic). */
  async redelegate(params: DelegateParams): Promise<DelegationReceipt> {
    return this.sign(params, "redelegation");
  }

  /**
   * Sign an ERC-7710 delegation as the delegator's Smart Account. If we don't
   * control the delegator (the user's root SA), fall back to a clearly-mocked
   * receipt — that edge is signed in the browser (Option A), not here.
   */
  private async sign(
    params: DelegateParams,
    kind: "delegation" | "redelegation",
  ): Promise<DelegationReceipt> {
    const delegator = this.keystore.get(params.fromAddress);
    if (!delegator) {
      console.warn(
        `[delegation] no server signer for delegator ${params.fromAddress} ` +
          `(the root edge is browser-signed — Option A); returning a MOCKED ${kind} receipt`,
      );
      return {
        delegationRef: `mocked:${params.toAddress.toLowerCase()}`,
        tx: mockedTx(kind),
      };
    }

    const delegation = createDelegation({
      environment: this.environment,
      from: params.fromAddress as ViemAddress,
      to: params.toAddress as ViemAddress,
      scope: {
        type: "erc20TransferAmount",
        tokenAddress: this.config.tokenAddress as ViemAddress,
        maxAmount: BigInt(params.budgetCap),
      },
    });
    const signature = await delegator.signDelegation({ delegation });
    const signedDelegation: SignedDelegation = { ...delegation, signature };

    // Ref = hash of the signature: unique (createDelegation salts each grant) and
    // stable, so `revoke` can find this exact signed struct to disable.
    const delegationRef = keccak256(signature);
    this.signed.set(delegationRef, signedDelegation);

    return {
      delegationRef,
      // Off-chain creation: a REAL delegation (real ERC-1271 signature) but no
      // relayed tx, so no hash. `mocked: false` — it is not a stub.
      tx: {
        kind,
        status: "confirmed",
        hash: null,
        relayerRef: null,
        explorerUrl: null,
        mocked: false,
      },
    };
  }

  /**
   * Revoke a delegation on-chain: relay `disableDelegation` through 1Shot. The
   * returned receipt is `submitted` (in-flight) carrying the 1Shot execution id;
   * the webhook confirms it. A delegation we never signed server-side (the mocked
   * root edge) can't be disabled here → a clearly-mocked revocation receipt.
   */
  async revoke(params: RevokeParams): Promise<TxReceipt> {
    const ref = params.delegation.delegationRef;
    const signedDelegation = ref ? this.signed.get(ref) : undefined;
    if (!signedDelegation) {
      console.warn(
        `[delegation] no signed delegation for ref ${ref ?? "<none>"} ` +
          `(browser-signed/mock edge); returning a MOCKED revocation receipt`,
      );
      return mockedTx("revocation");
    }

    // `disableDelegation(Delegation)` calldata — the endpoint executes this method
    // from its escrow wallet. 1Shot takes named params matching the configured
    // ABI input; for disableDelegation that is the single `_delegation` struct.
    // (Param name/shape must match the dashboard endpoint — see myTasks.md.)
    // We also keep the encoded calldata to prove the struct round-trips locally.
    contracts.DelegationManager.encode.disableDelegation({
      delegation: signedDelegation,
    });

    const execution = await this.relay.executeMethod(
      this.config.delegationMethodId,
      { _delegation: toRelayStruct(signedDelegation) },
      `revoke delegation ${ref}`,
    );

    return {
      kind: "revocation",
      status: "submitted",
      hash: null,
      relayerRef: execution.executionId,
      explorerUrl: null,
      mocked: false,
    };
  }
}

/** A clearly-mocked tx receipt for an edge we cannot relay/sign server-side. */
function mockedTx(kind: TxReceipt["kind"]): TxReceipt {
  return {
    kind,
    status: "confirmed",
    hash: null,
    relayerRef: null,
    explorerUrl: null,
    mocked: true,
  };
}

/** Flatten a signed delegation to the named-field struct 1Shot relays as params. */
function toRelayStruct(d: SignedDelegation): Record<string, unknown> {
  return {
    delegate: d.delegate,
    delegator: d.delegator,
    authority: d.authority,
    caveats: d.caveats.map((c) => ({
      enforcer: c.enforcer,
      terms: c.terms,
      args: c.args,
    })),
    salt: d.salt.toString(),
    signature: d.signature,
  };
}
