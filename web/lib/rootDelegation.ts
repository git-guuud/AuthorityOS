/**
 * Option A — the browser side of the ROOT → Manager grant, via **ERC-7715
 * Advanced Permissions**.
 *
 * The root authority in AuthorityOS is the user's MetaMask account. Earlier we
 * built a counterfactual Hybrid Smart Account in the browser and signed an
 * ERC-7710 delegation from it — but the MetaMask x402 facilitator rejects that
 * account model: it requires the payer to be an **EIP-7702** account (the EOA
 * upgraded in place to delegate to `EIP7702StatelessDeleGator`). We can't perform
 * that upgrade ourselves (pinned viem refuses to `signAuthorization` for injected
 * accounts), so we use the *second* qualification path the facilitator accepts:
 * ERC-7715.
 *
 * `requestExecutionPermissions` (`wallet_grantPermissions`) asks MetaMask for a
 * budget-scoped permission (`erc20-token-periodic`, USDC, granted to the Manager
 * Smart Account). MetaMask **auto-upgrades the user's EOA to a 7702 smart
 * account** (Flask 13.9.0+) — exactly the upgrade the facilitator demands — and
 * returns an already-encoded `permissionsContext` + the `delegationManager`. That
 * is the precise shape our PaymentPort feeds the x402 facilitator, so no
 * re-encoding happens on our side and creation stays off-chain (a signature
 * prompt, no tx, no funds spent until a redemption moves USDC).
 */

import type { Account, Chain, Transport, WalletClient, Hex } from "viem";
import { erc7715ProviderActions } from "@metamask/smart-accounts-kit/actions";
import type { Address, RootGrantWire } from "@authorityos/shared";

/** Default permission validity window: 1 day (seconds). */
const DEFAULT_EXPIRY_SECONDS = 24 * 60 * 60;
/** Default budget period: 1 year (seconds) — a single long window for the demo. */
const DEFAULT_PERIOD_SECONDS = 365 * 24 * 60 * 60;

/**
 * The subset of an ERC-7715 `PermissionResponse` we read. Kept structural so the
 * mapper is unit-testable without constructing the kit's full union type. Field
 * names track `@metamask/smart-accounts-kit` 1.x (7715-permission-types ≥0.7):
 * `delegationManager` is now top-level (was `signerMeta.delegationManager`) and
 * `dependencies` replaces `dependencyInfo`.
 */
export interface Erc7715PermissionResponse {
  /** The opaque, already-encoded permission context the facilitator redeems. */
  context?: Hex;
  /** 7702 account dependency info (factory/factoryData) for the upgraded account. */
  dependencies?: Array<{ factory: Hex; factoryData: Hex }>;
  /** The DelegationManager the permission redeems through (top-level in 7715 ≥0.7). */
  delegationManager?: Hex;
}

/**
 * Map an ERC-7715 permission response to the orchestrator wire form. The Manager
 * is the delegate (the permission's `to`); the delegator is the user's EOA
 * (which MetaMask upgraded to a 7702 account and whose USDC will move).
 */
export function toRootGrantWire(
  response: Erc7715PermissionResponse,
  delegate: Address,
  delegator: Address,
): RootGrantWire {
  const permissionsContext = response.context;
  const delegationManager = response.delegationManager;
  if (!permissionsContext) {
    throw new Error("ERC-7715 grant returned no permission context");
  }
  if (!delegationManager) {
    throw new Error("ERC-7715 grant returned no delegationManager");
  }
  return {
    delegate,
    delegator,
    permissionsContext,
    delegationManager,
    accountMetadata: response.dependencies?.map((d) => ({
      factory: d.factory,
      factoryData: d.factoryData,
    })),
  };
}

/**
 * Request the ROOT → Manager permission from MetaMask (ERC-7715). Prompts the
 * user to approve a budget-capped USDC spend that the Manager Smart Account may
 * redeem. Returns the wire form ready to POST to the orchestrator.
 */
export async function requestRootGrant(opts: {
  /** A connected wallet client (account present), e.g. wagmi's useWalletClient. */
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  /** The pre-minted Manager Smart Account the permission is granted to. */
  managerAddress: Address;
  chainId: number;
  /** ERC-20 the budget is denominated in (USDC). */
  tokenAddress: Address;
  /** USDC budget cap in smallest units (6dp), as a string. */
  budgetCap: string;
  /** Permission validity window in seconds (default 1 day). */
  expirySeconds?: number;
  /** Period the budget applies over, in seconds (default 1 year). */
  periodDurationSeconds?: number;
}): Promise<RootGrantWire> {
  const provider = opts.walletClient.extend(erc7715ProviderActions());
  const now = Math.floor(Date.now() / 1000);

  const [response] = await provider.requestExecutionPermissions([
    {
      chainId: opts.chainId,
      // The Manager Smart Account is the grantee that may redeem the spend
      // (`to` replaced the old `signer` field in 7715-permission-types ≥0.7).
      to: opts.managerAddress,
      expiry: now + (opts.expirySeconds ?? DEFAULT_EXPIRY_SECONDS),
      permission: {
        type: "erc20-token-periodic",
        // `isAdjustmentAllowed` now lives inside the permission (was top-level).
        isAdjustmentAllowed: true,
        data: {
          tokenAddress: opts.tokenAddress,
          periodAmount: BigInt(opts.budgetCap),
          periodDuration: opts.periodDurationSeconds ?? DEFAULT_PERIOD_SECONDS,
          justification:
            "AuthorityOS root → Manager mission budget (budget-capped USDC)",
        },
      },
    },
  ]);

  if (!response) {
    throw new Error("ERC-7715 permission request returned no grant");
  }
  return toRootGrantWire(response, opts.managerAddress, opts.walletClient.account.address);
}
