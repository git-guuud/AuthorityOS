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
 * edge — root EOA → Manager — is the browser-granted ERC-7715 permission
 * (Option A). On ingest we DECODE that opaque context into its root→Manager
 * delegation and seed the Manager's chain with it, so every server-signed edge
 * after it chains to its delegator's own inbound delegation:
 * `createDelegation({ parentDelegation })` sets `authority = hash(parent)`, a
 * genuine *subset* of the authority the delegator actually holds. The result is
 * one continuous authority path — root EOA → Manager → specialist → … — so a
 * downstream agent's redemption traces all the way back to the user's EOA whose
 * USDC moves, not just to the Manager (the step-5 multi-hop graph; STATUS.md).
 */

import { keccak256, type Hex, type Address as ViemAddress } from "viem";
import {
  createDelegation,
  getSmartAccountsEnvironment,
  type SmartAccountsEnvironment,
  type Delegation as ToolkitDelegation,
} from "@metamask/smart-accounts-kit";
import { createx402DelegationProvider } from "@metamask/smart-accounts-kit/experimental";
import {
  decodeDelegations,
  encodeDelegations,
} from "@metamask/smart-accounts-kit/utils";
import type { Address, RootGrantWire } from "@authorityos/shared";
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
 * A browser-granted ROOT → Manager permission (ERC-7715 Advanced Permissions).
 * Unlike a server-signed {@link SignedDelegation}, the permission context is an
 * opaque, already-encoded blob MetaMask returns — we never re-encode it. The
 * `delegator` is the user's EOA (upgraded in place to a 7702 account), the
 * account whose USDC moves when the Manager redeems.
 */
interface Erc7715RootGrant {
  delegate: Address;
  delegator: Address;
  permissionsContext: Hex;
  delegationManager: Hex;
  accountMetadata?: Array<{ factory: Hex; factoryData: Hex }>;
}

/**
 * Capability mixed into the real DelegationPort: ingest a browser-granted root
 * permission (Option A — ERC-7715). The orchestrator's HTTP layer feature-detects
 * this so the mock adapter (which doesn't implement it) is simply skipped.
 */
export interface RootDelegationSink {
  ingestSignedRootDelegation(wire: RootGrantWire): { delegationRef: string };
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
  private readonly environment: SmartAccountsEnvironment;
  /** delegationRef → the signed delegation, so `revoke` can find + discard it. */
  private readonly signed = new Map<string, SignedDelegation>();
  /**
   * Browser-granted ROOT → Manager permissions (Option A — ERC-7715), indexed
   * three ways: by edge ("delegator→delegate") so `sign()` returns it as REAL for
   * that edge; by delegate (lowercased) so `buildRedemption` redeems it directly
   * when the Manager pays; and by delegationRef so `revoke` can discard it. The
   * root delegator is the user's MetaMask account, which the keystore can't sign
   * as; the UI requests the permission and posts the context here.
   */
  private readonly rootGrantByEdge = new Map<string, Erc7715RootGrant>();
  private readonly rootGrantByDelegate = new Map<string, Erc7715RootGrant>();
  private readonly rootGrantByRef = new Map<string, Erc7715RootGrant>();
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
    this.environment = getSmartAccountsEnvironment(config.chainId);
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
   * Ingest a browser-granted root → Manager permission (Option A — ERC-7715). The
   * UI requests the permission from MetaMask (which upgrades the user's EOA to a
   * 7702 account and returns the encoded context) and posts it; we retain the
   * grant so `sign()` returns it as real for the root edge, `buildRedemption`
   * redeems it directly when the Manager pays, and `revoke` can discard it. The
   * ref is the keccak of the opaque context (stable + unique per grant).
   */
  ingestSignedRootDelegation(wire: RootGrantWire): { delegationRef: string } {
    const grant: Erc7715RootGrant = {
      delegate: wire.delegate,
      delegator: wire.delegator,
      permissionsContext: wire.permissionsContext as Hex,
      delegationManager: wire.delegationManager as Hex,
      accountMetadata: wire.accountMetadata?.map((m) => ({
        factory: m.factory as Hex,
        factoryData: m.factoryData as Hex,
      })),
    };
    const delegationRef = keccak256(grant.permissionsContext);
    this.rootGrantByEdge.set(edgeKey(wire.delegator, wire.delegate), grant);
    this.rootGrantByDelegate.set(wire.delegate.toLowerCase(), grant);
    this.rootGrantByRef.set(delegationRef, grant);
    // Seed the Manager's authority chain with the DECODED 7715 root delegation so
    // its server-signed children chain onto it (authority = hash(root)), rooting
    // the whole multi-hop graph at the user's EOA rather than at the Manager. The
    // context MetaMask returns is an ABI-encoded delegation array (leaf → root);
    // for the root grant it is the single EOA → Manager link. `sign()` and
    // `buildRedemption` then treat the 7715 root exactly like any other inbound
    // delegation, generalizing the proven single-hop path to N hops (step 5).
    this.chainByDelegate.set(
      wire.delegate.toLowerCase(),
      decodeDelegations(grant.permissionsContext),
    );
    console.log(
      `[delegation] ingested ERC-7715 root permission ` +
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
    // Option A: the root → Manager edge was granted in the browser (ERC-7715,
    // MetaMask-managed account) and ingested. Use that real permission rather than
    // signing server-side (we don't hold the root key) or falling back to a mock.
    const rootGrant = this.rootGrantByEdge.get(
      edgeKey(params.fromAddress, params.toAddress),
    );
    if (rootGrant) {
      return {
        delegationRef: keccak256(rootGrant.permissionsContext),
        // A REAL ERC-7715 permission (MetaMask-approved); off-chain creation, so
        // no tx / hash. Not a stub → `mocked: false`.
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
    // holds an inbound delegation, chain this grant onto it so its `authority` is
    // `hash(parent)` — a genuine subset of the authority it was granted. The
    // root EOA → Manager edge is an ERC-7715 permission, but `ingest` already
    // decoded it into the Manager's chain, so a Manager → specialist edge chains
    // straight onto the 7715 root (and a specialist → sub edge onto that, etc.).
    // The whole graph therefore roots at the user's EOA, not at the Manager —
    // this is what makes the multi-hop redemption reach real funds (step 5).
    const parentChain = this.chainByDelegate.get(params.fromAddress.toLowerCase());
    const parentDelegation = parentChain?.[0];

    const base = {
      environment: this.environment,
      from: params.fromAddress as ViemAddress,
      to: params.toAddress as ViemAddress,
      scope: {
        type: "erc20TransferAmount" as const,
        tokenAddress: this.config.tokenAddress as ViemAddress,
        maxAmount: BigInt(params.budgetCap),
      },
    };
    // Branch explicitly: `createDelegation`'s options are a discriminated union
    // (scope-only ROOT_AUTHORITY grant vs. a `parentDelegation`-chained subset), so
    // a conditional spread of `parentDelegation` doesn't narrow cleanly.
    const delegation = parentDelegation
      ? createDelegation({ ...base, parentDelegation })
      : createDelegation(base);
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

    // The ROOT → Manager edge is an ingested ERC-7715 grant — discard it from
    // every 7715 index so it can never again be presented for redemption.
    const rootGrant = ref ? this.rootGrantByRef.get(ref) : undefined;
    if (ref && rootGrant) {
      this.rootGrantByRef.delete(ref);
      this.rootGrantByEdge.delete(edgeKey(rootGrant.delegator, rootGrant.delegate));
      this.rootGrantByDelegate.delete(rootGrant.delegate.toLowerCase());
      // Also drop the decoded root we seeded into the Manager's chain at ingest,
      // so the grant can never again anchor a downstream redemption.
      this.chainByDelegate.delete(rootGrant.delegate.toLowerCase());
      console.log(
        `[delegation] revoked off-chain ${rootGrant.delegator} → ` +
          `${rootGrant.delegate} (ERC-7715 ref ${ref.slice(0, 12)}…) — grant discarded`,
      );
      return {
        kind: "revocation",
        status: "confirmed",
        hash: null,
        explorerUrl: null,
        mocked: false,
      };
    }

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
    const buyer = ctx.buyerAddress;

    // The x402 facilitator — not the buyer agent — is the account that submits the
    // on-chain `redeemDelegations`, but ERC-7710 requires the *leaf delegate* to be
    // the redeemer. So a buyer can never hand its authority chain over verbatim
    // (the facilitator isn't its delegate → the redemption reverts; STATUS s4).
    // Instead we chain a fresh buyer → facilitator sub-hop onto that chain via the
    // smart-accounts-kit `createx402DelegationProvider`: it mints an open delegation
    // FROM the buyer, constrains its redeemer to the seller's facilitator addresses,
    // signs it as the buyer's Smart Account, then
    // `encodeDelegations([subHop, ...parentChain])` — so the facilitator becomes the
    // leaf delegate while authority still traces back to the user's EOA whose USDC
    // moves. The parent chain differs by buyer (the only branch below):

    // (a) Manager-as-buyer (single-hop proof): the buyer IS the ERC-7715 grantee,
    //     so the parent context is MetaMask's own encoded grant used verbatim (the
    //     proven path). Only the Manager signs the sub-hop, so only it is upgraded.
    const rootGrant = this.rootGrantByDelegate.get(buyer.toLowerCase());
    if (rootGrant) {
      return this.redeemViaFacilitatorSubHop(
        buyer,
        rootGrant.permissionsContext,
        [buyer],
        ctx,
      );
    }

    // (b) Multi-hop: a downstream agent (specialist / sub-agent) is the buyer. Its
    //     inbound chain was parent-chained onto the decoded 7715 root at `sign()`
    //     time, so it already ends in the user's EOA grant. Encode that chain as
    //     the parent context, then add the buyer → facilitator sub-hop. EVERY
    //     keystore-controlled signer along the chain (each intermediate delegator,
    //     plus the buyer, which signs the new sub-hop) has a hop the Delegation
    //     manager ERC-1271-validates at settle, so each needs its EIP-7702 upgrade
    //     on-chain first. The user's EOA root is already 7702-upgraded by MetaMask
    //     via the 7715 grant, so the keystore doesn't control it and it's excluded.
    const chain = this.chainByDelegate.get(buyer.toLowerCase());
    if (!chain || chain.length === 0) {
      throw new Error(
        `[delegation] no delegation held for buyer ${buyer}; ` +
          `cannot redeem an x402 payment (agent was never delegated to)`,
      );
    }
    const upgradeTargets = [
      buyer,
      ...chain
        .map((d) => d.delegator as Address)
        .filter((delegator) => this.keystore.controls(delegator)),
    ];
    return this.redeemViaFacilitatorSubHop(
      buyer,
      encodeDelegations(chain),
      upgradeTargets,
      ctx,
    );
  }

  /**
   * Mint + sign a buyer → facilitator sub-hop onto `parentPermissionContext` (the
   * buyer's full authority chain back to the user's EOA) and return the x402
   * redemption payload. Generalizes the proven single-hop Manager branch to an
   * N-hop chain: `createx402DelegationProvider` decodes the parent context, chains
   * an open delegation from the buyer (authority = hash(parent leaf)), constrains
   * its redeemer to the facilitator addresses, signs it as the buyer's Smart
   * Account, and re-encodes `[subHop, ...parentChain]` — the facilitator is the
   * leaf redeemer while `delegator` (whose USDC moves) stays the root of the chain.
   *
   * Every controlled signer in `upgradeTargets` has its EIP-7702 DeleGator upgrade
   * put on-chain first (idempotent, via the keystore's gas sponsor) so its hop
   * carries the contract code the DelegationManager's ERC-1271 check needs by the
   * time the facilitator submits `redeemDelegations`. A no-op without a sponsor —
   * the live settle then reverts at the un-upgraded hop until one is funded
   * (myTasks.md); the offline encoding is unaffected.
   */
  private async redeemViaFacilitatorSubHop(
    buyer: Address,
    parentPermissionContext: Hex,
    upgradeTargets: Address[],
    ctx: RedemptionContext,
  ): Promise<DelegationRedemption> {
    const buyerAccount = this.keystore.get(buyer);
    if (!buyerAccount) {
      throw new Error(
        `[delegation] no signer for buyer ${buyer}; ` +
          `cannot build the buyer→facilitator redeemer sub-hop`,
      );
    }
    // Dedupe case-insensitively while preserving order (buyer first, then each
    // intermediate delegator leaf→root) so we submit at most one upgrade per EOA.
    const seen = new Set<string>();
    for (const addr of upgradeTargets) {
      const key = addr.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      await this.keystore.ensureUpgraded(addr);
    }

    const provider = createx402DelegationProvider({
      account: buyerAccount,
      parentPermissionContext,
      // The facilitator submits the settle tx, so the sub-hop's redeemer MUST be
      // constrained to one of the seller's facilitator addresses (Option A).
      redeemers: {
        requireRedeemers: true,
        addresses: ctx.facilitatorAddresses ?? [],
      },
    });
    const payload = await provider({
      scheme: "exact",
      network: ctx.network,
      asset: ctx.asset,
      amount: ctx.amount.toString(),
      payTo: ctx.payTo,
      maxTimeoutSeconds: 300,
      extra: ctx.facilitatorAddresses
        ? { facilitatorAddresses: ctx.facilitatorAddresses }
        : undefined,
    });
    return {
      delegationManager: payload.delegationManager,
      permissionContext: payload.permissionContext,
      delegator: payload.delegator,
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
