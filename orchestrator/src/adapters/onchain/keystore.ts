/**
 * AgentKeystore — the real on-chain identities the orchestrator controls.
 *
 * Each non-root agent acts as its own account (the ERC-7710 *delegate*). The
 * redelegation spike (commit 0c8c233) proved a delegate that *redelegates* a
 * subset of authority must validate its signature via ERC-1271
 * (`isValidSignature`) at redemption — which needs contract code; a bare EOA has
 * none and the redeem reverts. We satisfy that with **EIP-7702**: each agent is a
 * deterministic EOA the orchestrator controls, *upgraded in place* to the
 * `EIP7702StatelessDeleGator` implementation — the exact account model the
 * MetaMask x402 facilitator demands (it rejected our earlier counterfactual
 * Hybrid Smart Account; see STATUS sessions 2 + 5). So this keystore mints and
 * RETAINS **`Implementation.Stateless7702`** MetaMask Smart Accounts (a DeleGator
 * over the agent's EOA) so:
 *   - the real IdentityPort can hand the engine an agent's address (= its EOA),
 *   - the real DelegationPort can sign *as* an agent — `get()` returns the
 *     retained account whose `signDelegation` (ERC-1271) makes a redelegation
 *     redemption-safe — and
 *   - `ensureUpgraded()` can put the 7702 delegation on-chain (a type-4 tx via an
 *     injected gas sponsor) before a redemption settles, so the DelegationManager's
 *     ERC-1271 check on that hop passes.
 *
 * Signing a delegation is OFF-CHAIN (EIP-712) and needs no on-chain code, so an
 * agent can grant/redelegate authority before its EOA is upgraded — the whole
 * off-chain authority thesis still holds. Only the one hop actually *redeemed*
 * on-chain (the Manager, in the single-hop proof) needs `ensureUpgraded()` first.
 * The owner keys hold NO funds (Option A: USDC stays in the user's root account
 * and moves only via delegation redemption); a separate sponsor pays the upgrade
 * gas. Upgrading the intermediate agents for the multi-hop graph is the deferred
 * step 5 (STATUS.md).
 *
 * Identities are **deterministic**: the owner key is keccak256(seed:counter), so
 * a fresh orchestrator process replays the exact same agent addresses every run —
 * the same reproducibility the mock adapter gives, but backed by real keys + a
 * real ERC-1271 signer. Override the seed via AGENT_KEY_SEED (keep it out of git
 * if you want unguessable addresses).
 *
 * In-memory + single-process — same lifetime as the mission store.
 */

import { type Hex, type PublicClient, type SignedAuthorization, keccak256, stringToBytes } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import {
  Implementation,
  toMetaMaskSmartAccount,
  getSmartAccountsEnvironment,
  type SmartAccountsEnvironment,
  type MetaMaskSmartAccount,
} from "@metamask/smart-accounts-kit";
import type { Address } from "@authorityos/shared";

/**
 * The minimal on-chain surface needed to put an agent's EIP-7702 upgrade on-chain.
 * Injected so the upgrade logic (which *signs* the authorization) is unit-testable
 * offline with a fake, and a live run drives it through a funded sponsor EOA. The
 * sponsor pays the gas; the authorization itself is signed by the agent's own key.
 */
export interface UpgradeSponsor {
  /** The account's current on-chain code — used to skip an already-upgraded EOA. */
  getCode(address: Address): Promise<Hex | undefined>;
  /** The authority EOA's authorization nonce (its current transaction count). */
  getNonce(address: Address): Promise<number>;
  /** Submit a type-4 tx carrying the signed authorization; resolves to the tx hash once mined. */
  submitUpgrade(authorization: SignedAuthorization, authority: Address): Promise<Hex>;
}

/** Result of an `ensureUpgraded` call — whether a tx was sent and its hash. */
export interface UpgradeResult {
  /** True if this call submitted a new upgrade tx; false if it was already upgraded or skipped. */
  upgraded: boolean;
  /** The upgrade tx hash if one was submitted, else null. */
  txHash: Hex | null;
}

/** The EIP-7702 delegation-designator prefix prepended to the implementation address. */
const EIP7702_PREFIX = "0xef0100";

/** Does `code` show the EOA is already delegated to `impl` (an EIP-7702 account)? */
function isDelegatedTo(code: Hex | undefined, impl: Hex): boolean {
  if (!code || code === "0x") return false;
  return code.toLowerCase() === `${EIP7702_PREFIX}${impl.slice(2).toLowerCase()}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class AgentKeystore {
  private n = 0;
  private readonly chainId: number;
  private readonly environment: SmartAccountsEnvironment;
  /** address (lowercased) → Smart Account, so the DelegationPort can sign as an agent. */
  private readonly byAddress = new Map<string, MetaMaskSmartAccount>();
  /** address (lowercased) → owner key, so `ensureUpgraded` can sign the 7702 authorization. */
  private readonly ownerByAddress = new Map<string, PrivateKeyAccount>();

  /**
   * @param client viem public client (the chain's RPC) — `toMetaMaskSmartAccount`
   *   uses it to build the account; its `chain` selects the DeleGator environment.
   * @param seed deterministic key-derivation seed (AGENT_KEY_SEED in prod).
   * @param sponsor optional gas sponsor for the on-chain EIP-7702 upgrade. Without
   *   one, `ensureUpgraded` is a warned no-op (offline/test, or before a sponsor is
   *   funded) — a live x402 settle then reverts at the un-upgraded hop (myTasks.md).
   */
  constructor(
    private readonly client: PublicClient,
    private readonly seed = process.env.AGENT_KEY_SEED ?? "authorityos-demo",
    private readonly sponsor?: UpgradeSponsor,
  ) {
    const chainId = client.chain?.id;
    if (!chainId) {
      throw new Error("[keystore] public client has no chain — cannot select the DeleGator environment");
    }
    this.chainId = chainId;
    this.environment = getSmartAccountsEnvironment(chainId);
  }

  /**
   * Derive + retain the next deterministic agent account: a `Stateless7702`
   * MetaMask Smart Account over a fresh EOA (its address IS the EOA address —
   * 7702 upgrades in place, so there is no counterfactual address). Async because
   * `toMetaMaskSmartAccount` resolves account state through the client.
   */
  async create(): Promise<MetaMaskSmartAccount> {
    const counter = this.n++;
    const privateKey = keccak256(stringToBytes(`${this.seed}:${counter}`)) as Hex;
    const owner = privateKeyToAccount(privateKey);
    const account = await toMetaMaskSmartAccount({
      client: this.client,
      implementation: Implementation.Stateless7702,
      // 7702 has no counterfactual address — the account *is* the owner EOA,
      // upgraded in place by an on-chain authorization (see `ensureUpgraded`).
      address: owner.address,
      signer: { account: owner },
    });
    this.byAddress.set(account.address.toLowerCase(), account);
    this.ownerByAddress.set(account.address.toLowerCase(), owner);
    return account;
  }

  /** The retained Smart Account for an address (case-insensitive), or undefined. */
  get(address: Address): MetaMaskSmartAccount | undefined {
    return this.byAddress.get(address.toLowerCase());
  }

  /** Whether this keystore controls (can sign as) the given address. */
  controls(address: Address): boolean {
    return this.byAddress.has(address.toLowerCase());
  }

  /**
   * Put an agent's EIP-7702 upgrade on-chain so its EOA delegates to the
   * `EIP7702StatelessDeleGator` implementation — giving it the contract code the
   * DelegationManager's ERC-1271 (`isValidSignature`) check needs when this hop is
   * redeemed at settle. Idempotent (skips an already-delegated EOA) so it can be
   * called before every redemption with at most one tx per account.
   *
   * The authorization is signed by the agent's OWN key (a local account, so viem's
   * `signAuthorization` works — the injected-account restriction that blocked the
   * browser in session 2 does not apply server-side); a separate funded sponsor
   * submits the type-4 tx and pays gas, so the authorization nonce is the agent's
   * current tx count. Without a sponsor this warns and no-ops (offline tests, or
   * before the sponsor is funded — myTasks.md).
   */
  async ensureUpgraded(address: Address): Promise<UpgradeResult> {
    const owner = this.ownerByAddress.get(address.toLowerCase());
    if (!owner) {
      throw new Error(
        `[keystore] cannot upgrade ${address}: not a controlled account (mint it via create() first)`,
      );
    }
    if (!this.sponsor) {
      console.warn(
        `[keystore] no gas sponsor configured (set GAS_SPONSOR_KEY) — skipping the ` +
          `EIP-7702 upgrade of ${address}. A LIVE x402 settle will revert at this hop ` +
          `(ERC-1271 on un-upgraded code) until the sponsor is funded (myTasks.md).`,
      );
      return { upgraded: false, txHash: null };
    }

    const impl = this.environment.implementations.EIP7702StatelessDeleGatorImpl as Hex;
    // Idempotent: a fresh process re-uses an already-upgraded EOA — don't re-send.
    const code = await this.sponsor.getCode(address);
    if (isDelegatedTo(code, impl)) {
      return { upgraded: false, txHash: null };
    }

    const nonce = await this.sponsor.getNonce(address);
    const authorization = await owner.signAuthorization({
      contractAddress: impl,
      chainId: this.chainId,
      nonce,
    });
    const txHash = await this.sponsor.submitUpgrade(authorization, address);
    console.log(
      `[keystore] upgraded ${address} → EIP-7702 DeleGator (impl ${impl.slice(0, 10)}…) ` +
        `via sponsor — tx ${txHash}`,
    );
    // The tx is mined, but the very next reader (our own sub-hop signing via
    // viem's `isDeployed`, and later the facilitator's settle) calls `getCode`
    // immediately — and a load-balanced public RPC can lag the just-mined code
    // across nodes, so an undeployed-looking 7702 account makes signing
    // ERC-6492-wrap and throw. Poll until the delegation is actually visible so
    // the upgrade is observable before we hand control back. (A private RPC
    // avoids the lag entirely — recommended for a live run.)
    await this.waitForUpgradeVisible(address, impl);
    return { upgraded: true, txHash };
  }

  /**
   * Poll `getCode` until the EOA's EIP-7702 delegation is observable on the RPC
   * the signer will use, so a just-mined upgrade doesn't race the next `getCode`.
   * Bounded; warns rather than throws if propagation is unusually slow (the tx
   * already succeeded — a retry / private RPC resolves it).
   */
  private async waitForUpgradeVisible(
    address: Address,
    impl: Hex,
    attempts = 20,
    delayMs = 750,
  ): Promise<void> {
    for (let i = 0; i < attempts; i++) {
      if (isDelegatedTo(await this.sponsor!.getCode(address), impl)) return;
      await sleep(delayMs);
    }
    console.warn(
      `[keystore] upgrade tx for ${address} mined but its 7702 code is not yet ` +
        `visible after ${attempts} polls — signing may race. Use a stable RPC_URL ` +
        `(a private endpoint) for a reliable live settle.`,
    );
  }

  /** Number of identities minted — handy for tests/diagnostics. */
  get size(): number {
    return this.byAddress.size;
  }
}
