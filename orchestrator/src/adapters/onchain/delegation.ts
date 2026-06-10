/**
 * REAL DelegationPort — ERC-7710 authority flow backed by the shared
 * {@link AgentKeystore} (the agents' Smart Accounts).
 *
 * Delegation lifecycle is entirely OFF-CHAIN in this design (Option A):
 *
 *   delegate / redelegate — CREATION IS OFF-CHAIN. An ERC-7710 delegation is an
 *     EIP-712 message; granting authority is just signing it (ERC-1271, via the
 *     delegator Smart Account). No tx, no gas, no funds — the same mechanic the
 *     Day-1 `spike:delegation` / `spike:redelegation` proved. We sign as the
 *     delegator SA the keystore controls, retain the signed delegation (so
 *     `revoke` can find it), and return a REAL but hash-less receipt.
 *
 *     The one exception is the ROOT → Manager edge: its delegator is the user's
 *     MetaMask Smart Account, signable only in the browser. That's a decided,
 *     separate task (Option A — the UI pre-signs and posts it). Until it lands,
 *     this adapter cannot sign as the root, so it returns a clearly-MOCKED
 *     receipt for any delegator it doesn't control — keeping every server-signable
 *     edge real and honestly flagging the single browser edge.
 *
 *   revoke — OFF-CHAIN TEARDOWN. The signed delegations live only here (the
 *     orchestrator holds every grant; nothing is broadcast until a redemption
 *     moves USDC). Revoking discards the signed delegation from this adapter so it
 *     can never again be presented for redemption — which faithfully removes the
 *     practical authority. There is no relayer: an on-chain `disableDelegation` is
 *     delegator-gated (only the delegator SA may call it) and needs the SA
 *     deployed + funded, out of scope for the demo. The receipt is REAL but
 *     hash-less (symmetric with off-chain creation), not a stub.
 *
 * Delegations are PARENT-CHAINED (the `spike:redelegation` shape). The first
 * edge — root → Manager — is a ROOT_AUTHORITY grant (signed in the browser,
 * Option A). Every edge after it chains to the delegator's own inbound
 * delegation: `createDelegation({ parentDelegation })` sets `authority =
 * hash(parent)`, so the grant is a genuine *subset* of authority the delegator
 * actually holds, not a fresh root grant minted out of thin air. We retain each
 * delegate's full chain (leaf → … → root) so a redemption can present the whole
 * authority path back to the root Smart Account whose USDC moves.
 */

import { keccak256, type Hex, type Address as ViemAddress } from "viem";
import {
  createDelegation,
  getDeleGatorEnvironment,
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
}

export class RealDelegationAdapter
  implements DelegationPort, RootDelegationSink, RedemptionProvider
{
  private readonly environment: DeleGatorEnvironment;
  /** delegationRef → the signed delegation, so `revoke` can find + discard it. */
  private readonly signed = new Map<string, SignedDelegation>();
  /**
   * Browser-signed edges (Option A): "delegator→delegate" → signed delegation.
   * The root → Manager delegator is the user's browser Smart Account, which the
   * keystore can't sign as; instead the UI pre-signs it and posts it here, and
   * `sign()` returns it as a REAL grant for that edge.
   */
  private readonly preSignedEdges = new Map<string, SignedDelegation>();
  /**
   * delegate address (lowercased) → its full authority chain, ordered leaf → root
   * (the delegate's own inbound delegation first, then its parent, … , ending in
   * the ROOT_AUTHORITY grant). Built up as edges are signed: each new grant
   * prepends itself to its delegator's chain. The real x402 PaymentPort looks an
   * agent up here to redeem the *whole* chain when it pays (Option A —
   * {@link buildRedemption}), so the spend traces back to the root's funds.
   */
  private readonly chainByDelegate = new Map<string, SignedDelegation[]>();

  constructor(
    private readonly keystore: AgentKeystore,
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
   * we reconstruct the toolkit struct, retain it (so `revoke` can discard it and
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
    // Root of the authority tree: the Manager's chain is just this one grant,
    // and every edge the Manager later signs chains onto it.
    this.chainByDelegate.set(wire.delegate.toLowerCase(), [signedDelegation]);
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
        // creation, so no tx / hash. Not a stub → `mocked: false`.
        tx: {
          kind,
          status: "confirmed",
          hash: null,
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

    // Parent-chaining (the `spike:redelegation` shape): if the delegator itself
    // holds an inbound delegation, chain this grant onto it so its `authority`
    // is `hash(parent)` — a genuine *subset* of the authority the delegator was
    // granted, redeemable all the way back to the root. A delegator with no
    // inbound chain (only the user's root SA, signed in the browser) would mint a
    // fresh ROOT_AUTHORITY grant — but in practice that edge is the pre-signed
    // one handled above, so server-signed edges here are always chained.
    const parentChain = this.chainByDelegate.get(params.fromAddress.toLowerCase());
    const parentDelegation = parentChain?.[0];

    const delegation = createDelegation({
      environment: this.environment,
      from: params.fromAddress as ViemAddress,
      to: params.toAddress as ViemAddress,
      ...(parentDelegation ? { parentDelegation } : {}),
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
    // The delegate's chain is this new grant prepended to the delegator's chain
    // (leaf → root). Redemption presents this whole path to the DelegationManager.
    this.chainByDelegate.set(
      params.toAddress.toLowerCase(),
      parentChain ? [signedDelegation, ...parentChain] : [signedDelegation],
    );

    return {
      delegationRef,
      // Off-chain creation: a REAL delegation (real ERC-1271 signature) but no
      // tx, so no hash. `mocked: false` — it is not a stub.
      tx: {
        kind,
        status: "confirmed",
        hash: null,
        explorerUrl: null,
        mocked: false,
      },
    };
  }

  /**
   * Revoke a delegation by tearing it down OFF-CHAIN. The signed delegation lives
   * only in this adapter (nothing is broadcast until a redemption moves USDC), so
   * forgetting it here means it can never again be presented for redemption — a
   * faithful revocation of the practical authority. We drop the grant from every
   * map (the ref index, the edge index, and the delegate's authority chain). A
   * delegation we never held (unknown ref) → a clearly-mocked receipt.
   */
  async revoke(params: RevokeParams): Promise<TxReceipt> {
    const ref = params.delegation.delegationRef;
    const signedDelegation = ref ? this.signed.get(ref) : undefined;
    if (!ref || !signedDelegation) {
      console.warn(
        `[delegation] no signed delegation for ref ${ref ?? "<none>"}; ` +
          `returning a MOCKED revocation receipt`,
      );
      return mockedTx("revocation");
    }

    // Forget the grant so it can never be redeemed again (off-chain teardown).
    this.signed.delete(ref);
    this.preSignedEdges.delete(
      edgeKey(signedDelegation.delegator, signedDelegation.delegate),
    );
    this.chainByDelegate.delete(signedDelegation.delegate.toLowerCase());

    console.log(
      `[delegation] revoked off-chain ${signedDelegation.delegator} → ` +
        `${signedDelegation.delegate} (ref ${ref.slice(0, 12)}…) — grant discarded`,
    );

    return {
      kind: "revocation",
      // A REAL off-chain authority teardown — no relayed tx, so no hash
      // (symmetric with off-chain creation). Not a stub → `mocked: false`.
      status: "confirmed",
      hash: null,
      explorerUrl: null,
      mocked: false,
    };
  }

  /**
   * Build the ERC-7710 redemption for a buyer agent's x402 spend (Option A —
   * {@link RedemptionProvider}, consumed by the real PaymentPort). We look up the
   * agent's full authority chain (leaf → root) and ABI-encode it as the
   * `permissionContext` the facilitator redeems; the `delegator` is the ROOT of
   * that chain — the account whose USDC actually moves.
   *
   * Because the chain is parent-linked (each `authority = hash(parent)`), the
   * DelegationManager can validate the whole path back to the root grant and pull
   * the spend from the root Smart Account, bounded by every cap along the way. A
   * *live* settlement still needs the root Smart Account funded with Base Sepolia
   * USDC (myTasks.md); the encoding itself is real toolkit output.
   */
  async buildRedemption(ctx: RedemptionContext): Promise<DelegationRedemption> {
    const chain = this.chainByDelegate.get(ctx.buyerAddress.toLowerCase());
    if (!chain || chain.length === 0) {
      throw new Error(
        `[delegation] no delegation held for buyer ${ctx.buyerAddress}; ` +
          `cannot redeem an x402 payment (agent was never delegated to)`,
      );
    }
    const [permissionContext] = encodePermissionContexts([chain]);
    if (!permissionContext) {
      throw new Error(
        `[delegation] failed to encode permission context for ${ctx.buyerAddress}`,
      );
    }
    // The last link is the ROOT_AUTHORITY grant; its delegator is the root Smart
    // Account whose funds the redemption draws on.
    const root = chain[chain.length - 1]!;
    return {
      delegationManager: this.environment.DelegationManager as Hex,
      permissionContext,
      delegator: root.delegator as Hex,
    };
  }
}

/** A clearly-mocked tx receipt for an edge we cannot sign/teardown server-side. */
function mockedTx(kind: TxReceipt["kind"]): TxReceipt {
  return {
    kind,
    status: "confirmed",
    hash: null,
    explorerUrl: null,
    mocked: true,
  };
}
