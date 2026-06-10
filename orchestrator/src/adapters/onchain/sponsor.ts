/**
 * ViemUpgradeSponsor — the live {@link UpgradeSponsor}: a funded EOA that pays the
 * gas to put an agent's EIP-7702 upgrade on-chain.
 *
 * EIP-7702 lets a *different* account submit the type-4 transaction that carries
 * an authorization signed by the account being upgraded (the "authority"). So the
 * agent signs the authorization with its own key (in the keystore) and this
 * sponsor — a single ETH-funded EOA — submits it for every agent, keeping the
 * agent keys fund-free (Option A). The sponsor needs only Base Sepolia ETH for
 * gas; it never holds the demo's USDC.
 *
 * Built only when GAS_SPONSOR_KEY is set (see createPorts); without it the
 * keystore's `ensureUpgraded` is a warned no-op and a live settle is blocked on
 * funding (myTasks.md).
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  type Chain,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Address } from "@authorityos/shared";
import type { UpgradeSponsor } from "./keystore.js";

export class ViemUpgradeSponsor implements UpgradeSponsor {
  private readonly account: ReturnType<typeof privateKeyToAccount>;
  private readonly wallet: WalletClient;

  /**
   * @param sponsorKey funded EOA private key paying the 7702 upgrade gas.
   * @param chain viem chain (Base Sepolia) — for the public + wallet clients.
   * @param publicClient the shared read client (tx count, code, receipt waits).
   * @param rpcUrl optional RPC override for the wallet client's transport.
   */
  constructor(
    sponsorKey: Hex,
    chain: Chain,
    private readonly publicClient: PublicClient,
    rpcUrl?: string,
  ) {
    this.account = privateKeyToAccount(sponsorKey);
    this.wallet = createWalletClient({
      account: this.account,
      chain,
      transport: http(rpcUrl),
    });
  }

  /** The sponsor's address (the gas payer) — handy for logging/funding. */
  get address(): Address {
    return this.account.address;
  }

  async getCode(address: Address): Promise<Hex | undefined> {
    return this.publicClient.getCode({ address: address as Hex });
  }

  async getNonce(address: Address): Promise<number> {
    return this.publicClient.getTransactionCount({ address: address as Hex });
  }

  /**
   * Submit the type-4 (EIP-7702) tx carrying `authorization` and wait for it to
   * mine. The tx target is the authority itself with empty calldata — activating
   * the delegation is all we need; no init call. Reverts surface as a throw.
   */
  async submitUpgrade(
    authorization: SignedAuthorization,
    authority: Address,
  ): Promise<Hex> {
    const hash = await this.wallet.sendTransaction({
      account: this.account,
      chain: this.wallet.chain,
      to: authority as Hex,
      data: "0x",
      authorizationList: [authorization],
    });
    await this.publicClient.waitForTransactionReceipt({ hash });
    return hash;
  }
}
