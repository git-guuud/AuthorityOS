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
  getSmartAccountsEnvironment,
  type SmartAccountsEnvironment,
  type Delegation as ToolkitDelegation,
} from "@metamask/smart-accounts-kit";
import { createx402DelegationProvider } from "@metamask/smart-accounts-kit/experimental";
import { encodeDelegations } from "@metamask/smart-accounts-kit/utils";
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
    // holds an inbound *toolkit* delegation, chain this grant onto it so its
    // `authority` is `hash(parent)` — a genuine subset of the authority it was
    // granted. NOTE: the root → Manager edge is now an ERC-7715 permission whose
    // context is opaque (no toolkit `Delegation` struct), so the Manager has no
    // entry here; a Manager → specialist edge therefore mints a fresh
    // ROOT_AUTHORITY toolkit grant rather than chaining onto the 7715 root.
    // Extending the chain *through* the 7715 context to the user's EOA is the
    // deferred multi-hop step (STATUS.md) — for the single-hop proof the Manager
    // is the buyer and redeems the 7715 grant directly (see `buildRedemption`).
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
    // Single-hop proof: the buyer is the Manager (the ERC-7715 grantee). The
    // browser-granted root permission delegates root EOA → Manager, but the x402
    // facilitator — not the Manager — is the account that submits the on-chain
    // `redeemDelegations`. ERC-7710 requires the *leaf delegate* to be the
    // redeemer, so we cannot hand the 7715 context over verbatim (the facilitator
    // isn't its delegate → the redemption reverts; see STATUS session 4).
    //
    // Instead we chain a Manager → facilitator sub-hop onto the 7715 root, via the
    // smart-accounts-kit `createx402DelegationProvider`: it mints an open
    // delegation FROM the Manager (the 7715 grant's delegate), constrains its
    // redeemer to the seller's advertised facilitator addresses, signs it as the
    // Manager Smart Account, then `encodeDelegations([childHop, ...rootChain])` —
    // so the facilitator becomes the leaf delegate while authority still traces
    // back through the 7715 context to the user's EOA, whose USDC moves.
    const rootGrant = this.rootGrantByDelegate.get(ctx.buyerAddress.toLowerCase());
    if (rootGrant) {
      const managerAccount = this.keystore.get(rootGrant.delegate);
      if (!managerAccount) {
        throw new Error(
          `[delegation] no Manager signer for ERC-7715 grantee ${rootGrant.delegate}; ` +
            `cannot build the Manager→facilitator redeemer sub-hop`,
        );
      }
      // The Manager signs the sub-hop, so the DelegationManager validates it via
      // ERC-1271 at settle — which needs the Manager's EOA to carry the
      // EIP-7702 DeleGator code. Put that upgrade on-chain (idempotent, via the
      // keystore's gas sponsor) BEFORE we hand back the redemption, so it has
      // landed by the time the facilitator submits `redeemDelegations`. A no-op
      // without a sponsor — the live settle then reverts here until one is funded
      // (myTasks.md); the offline encoding below is unaffected.
      await this.keystore.ensureUpgraded(rootGrant.delegate);
      const provider = createx402DelegationProvider({
        account: managerAccount,
        parentPermissionContext: rootGrant.permissionsContext,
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

    const chain = this.chainByDelegate.get(ctx.buyerAddress.toLowerCase());
    if (!chain || chain.length === 0) {
      throw new Error(
        `[delegation] no delegation held for buyer ${ctx.buyerAddress}; ` +
          `cannot redeem an x402 payment (agent was never delegated to)`,
      );
    }
    const permissionContext = encodeDelegations(chain);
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
