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
import { encodePermissionContexts } from "@metamask/delegation-toolkit/utils";
import type { Address, SignedDelegationWire } from "@authorityos/shared";
import type {
  DelegateParams,
  DelegationPort,
  DelegationReceipt,
  RevokeParams,
  TxReceipt,
} from "../../ports/index.js";
import type {
  DelegationRedemption,
  RedemptionContext,
  RedemptionProvider,
} from "./payment.js";
import type { AgentKeystore } from "./keystore.js";
import type { OneShotRelayClient } from "./oneshot.js";

/** A signed ERC-7710 delegation (the toolkit struct + its ERC-1271 signature). */
type SignedDelegation = ToolkitDelegation & { signature: Hex };

/**
 * Capability mixed into the real DelegationPort: ingest a browser-signed root
 * delegation (Option A). The orchestrator's HTTP layer feature-detects this so
 * the mock adapter (which doesn't implement it) is simply skipped.
 */
export interface RootDelegationSink {
  ingestSignedRootDelegation(wire: SignedDelegationWire): { delegationRef: string };
}

/** Does this DelegationPort accept a browser-signed root delegation (Option A)? */
export function isRootDelegationSink(
  port: unknown,
): port is RootDelegationSink {
  return (
    typeof port === "object" &&
    port !== null &&
    typeof (port as RootDelegationSink).ingestSignedRootDelegation === "function"
  );
}

/** Directed-edge key (delegator → delegate), case-insensitive. */
function edgeKey(from: Address, to: Address): string {
  return `${from.toLowerCase()}->${to.toLowerCase()}`;
}

export interface RealDelegationConfig {
  /** EVM chain id (Base Sepolia 84532) — selects the DeleGator environment. */
  chainId: number;
  /** ERC-20 the budget cap is denominated in (USDC). */
  tokenAddress: Address;
  /** 1Shot Transaction-endpoint id for `disableDelegation` (revocation relay). */
  delegationMethodId: string;
}

export class RealDelegationAdapter
  implements DelegationPort, RootDelegationSink, RedemptionProvider
{
  private readonly environment: DeleGatorEnvironment;
  /** delegationRef → the signed delegation, so `revoke` can rebuild the struct. */
  private readonly signed = new Map<string, SignedDelegation>();
  /**
   * Browser-signed edges (Option A): "delegator→delegate" → signed delegation.
   * The root → Manager delegator is the user's browser Smart Account, which the
   * keystore can't sign as; instead the UI pre-signs it and posts it here, and
   * `sign()` returns it as a REAL grant for that edge.
   */
  private readonly preSignedEdges = new Map<string, SignedDelegation>();
  /**
   * delegate address (lowercased) → its inbound signed delegation. The real
   * x402 PaymentPort looks an agent up here to redeem its delegation when it
   * pays (Option A — {@link buildRedemption}).
   */
  private readonly byDelegate = new Map<string, SignedDelegation>();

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
   * Ingest a browser-signed root → Manager delegation (Option A). The UI signs
   * it as the user's Smart Account (the only place that key lives) and posts it;
   * we reconstruct the toolkit struct, retain it (so `revoke` can rebuild it and
   * so `sign()` returns it as real for that edge), and return its ref.
   */
  ingestSignedRootDelegation(wire: SignedDelegationWire): { delegationRef: string } {
    const signedDelegation: SignedDelegation = {
      delegate: wire.delegate as ViemAddress,
      delegator: wire.delegator as ViemAddress,
      authority: wire.authority as Hex,
      caveats: wire.caveats.map((c) => ({
        enforcer: c.enforcer as ViemAddress,
        terms: c.terms as Hex,
        args: c.args as Hex,
      })),
      salt: wire.salt as Hex,
      signature: wire.signature as Hex,
    };
    const delegationRef = keccak256(signedDelegation.signature);
    this.signed.set(delegationRef, signedDelegation);
    this.preSignedEdges.set(
      edgeKey(wire.delegator, wire.delegate),
      signedDelegation,
    );
    this.byDelegate.set(wire.delegate.toLowerCase(), signedDelegation);
    console.log(
      `[delegation] ingested browser-signed root delegation ` +
        `${wire.delegator} → ${wire.delegate} (ref ${delegationRef.slice(0, 12)}…)`,
    );
    return { delegationRef };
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
    // Option A: the root → Manager edge was signed in the browser (the user's
    // Smart Account) and ingested. Use that real signed delegation rather than
    // signing server-side (we don't hold the root key) or falling back to a mock.
    const preSigned = this.preSignedEdges.get(
      edgeKey(params.fromAddress, params.toAddress),
    );
    if (preSigned) {
      return {
        delegationRef: keccak256(preSigned.signature),
        // A REAL ERC-7710 delegation (browser ERC-1271 signature); off-chain
        // creation, so no relayed tx / hash. Not a stub → `mocked: false`.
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
    this.byDelegate.set(params.toAddress.toLowerCase(), signedDelegation);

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

  /**
   * Build the ERC-7710 redemption for a buyer agent's x402 spend (Option A —
   * {@link RedemptionProvider}, consumed by the real PaymentPort). We look up the
   * agent's inbound signed delegation and ABI-encode it as the `permissionContext`
   * the facilitator redeems; the `delegator` is the account whose USDC moves.
   *
   * Flagged: each edge is currently signed as an independent ROOT_AUTHORITY-rooted
   * grant, so the context is the single inbound delegation. A *live* settlement of
   * a multi-hop spend additionally needs true parent-chaining (a DelegationPort
   * follow-up) and the root Smart Account funded with USDC (myTasks.md). The
   * encoding itself is real toolkit output.
   */
  async buildRedemption(ctx: RedemptionContext): Promise<DelegationRedemption> {
    const signed = this.byDelegate.get(ctx.buyerAddress.toLowerCase());
    if (!signed) {
      throw new Error(
        `[delegation] no delegation held for buyer ${ctx.buyerAddress}; ` +
          `cannot redeem an x402 payment (agent was never delegated to)`,
      );
    }
    const [permissionContext] = encodePermissionContexts([[signed]]);
    if (!permissionContext) {
      throw new Error(
        `[delegation] failed to encode permission context for ${ctx.buyerAddress}`,
      );
    }
    return {
      delegationManager: this.environment.DelegationManager as Hex,
      permissionContext,
      delegator: signed.delegator as Hex,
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
