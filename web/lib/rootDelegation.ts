/**
 * Option A — the browser side of the ROOT → Manager ERC-7710 delegation.
 *
 * The root authority in AuthorityOS is the user's MetaMask Smart Account. Its
 * delegations can only be signed where the key lives: the browser. So when the
 * orchestrator runs a real DelegationPort, the web app upgrades the connected
 * account to a counterfactual Smart Account, builds the root → Manager
 * delegation (budget-capped in USDC), and signs it (ERC-1271 / EIP-712) for the
 * user to approve in MetaMask — then posts the signature to the orchestrator,
 * which ingests it so that edge is a REAL grant the judges can verify.
 *
 * Creation is OFF-CHAIN (a signature, no tx, no funds): the Smart Account is
 * counterfactual and never deployed here — the same mechanic the Day-1
 * delegation spike proved.
 */

import type { Account, Chain, PublicClient, Transport, WalletClient, Hex } from "viem";
import {
  Implementation,
  toMetaMaskSmartAccount,
  createDelegation,
  getDeleGatorEnvironment,
  type MetaMaskSmartAccount,
} from "@metamask/delegation-toolkit";
import type { Address, SignedDelegationWire } from "@authorityos/shared";

/**
 * Fixed CREATE2 salt for the user's root Smart Account, so the same connected
 * EOA always derives the same root SA address across sessions (a stable root
 * node in the authority graph).
 */
const ROOT_DEPLOY_SALT =
  "0x0000000000000000000000000000000000000000000000000000000000000001" as Hex;

/**
 * Build (counterfactually) the user's root MetaMask Smart Account from the
 * connected wallet. The connected EOA is the Smart Account's owner; signing goes
 * through the wallet (MetaMask prompts the user). No deployment, no funds.
 */
export async function buildUserRootSmartAccount(opts: {
  /** A connected wallet client (account present), e.g. wagmi's useWalletClient. */
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  publicClient: PublicClient;
}): Promise<MetaMaskSmartAccount> {
  const owner = opts.walletClient.account;
  return toMetaMaskSmartAccount({
    client: opts.publicClient,
    implementation: Implementation.Hybrid,
    // Hybrid deploy params: [owner EOA, p256 keyIds[], xs[], ys[]] — owner-only.
    deployParams: [owner.address, [], [], []],
    deploySalt: ROOT_DEPLOY_SALT,
    signer: { walletClient: opts.walletClient },
  });
}

/** Map a toolkit delegation + its signature to the orchestrator wire form. */
export function toSignedDelegationWire(
  delegation: {
    delegate: Hex;
    delegator: Hex;
    authority: Hex;
    caveats: ReadonlyArray<{ enforcer: Hex; terms: Hex; args: Hex }>;
    salt: Hex;
  },
  signature: Hex,
): SignedDelegationWire {
  return {
    delegate: delegation.delegate as Address,
    delegator: delegation.delegator as Address,
    authority: delegation.authority,
    caveats: delegation.caveats.map((c) => ({
      enforcer: c.enforcer as Address,
      terms: c.terms,
      args: c.args,
    })),
    salt: delegation.salt,
    signature,
  };
}

/**
 * Build + sign the ROOT → Manager delegation, budget-capped in USDC. Prompts the
 * user to sign in MetaMask. Returns the wire form ready to POST.
 */
export async function signRootDelegation(opts: {
  rootAccount: MetaMaskSmartAccount;
  managerAddress: Address;
  chainId: number;
  tokenAddress: Address;
  /** USDC budget cap in smallest units (6dp), as a string. */
  budgetCap: string;
}): Promise<SignedDelegationWire> {
  const environment = getDeleGatorEnvironment(opts.chainId);
  const delegation = createDelegation({
    environment,
    from: opts.rootAccount.address,
    to: opts.managerAddress,
    scope: {
      type: "erc20TransferAmount",
      tokenAddress: opts.tokenAddress,
      maxAmount: BigInt(opts.budgetCap),
    },
  });
  const signature = await opts.rootAccount.signDelegation({ delegation });
  return toSignedDelegationWire(delegation, signature);
}
