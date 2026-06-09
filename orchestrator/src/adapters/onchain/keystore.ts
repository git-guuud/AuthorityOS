/**
 * AgentKeystore — the real on-chain identities the orchestrator controls.
 *
 * Each non-root agent acts as its own account (the ERC-7710 *delegate*). The
 * redelegation spike (commit 0c8c233) proved a delegate that *redelegates* a
 * subset of authority must be a MetaMask Smart Account, not an EOA: redemption
 * validates the delegator's signature via ERC-1271 (`isValidSignature`), which
 * needs contract code — an EOA has none and the redeem reverts. So this keystore
 * mints and RETAINS **counterfactual Hybrid MetaMask Smart Accounts** (DeleGators)
 * so:
 *   - the real IdentityPort can hand the engine an agent's Smart Account address,
 *     and
 *   - the real DelegationPort (next) can later sign *as* an agent — `get()`
 *     returns the retained Smart Account, whose `signDelegation` (ERC-1271) is
 *     what makes a redelegation redemption-safe.
 *
 * The accounts are **counterfactual** (not yet deployed): their address is the
 * deterministic CREATE2 address derived from owner + salt + implementation, so we
 * can reference and delegate to them with no on-chain tx or funds. Actual
 * deployment (4337 initCode) happens lazily at first redemption — a
 * DelegationPort concern, out of scope here.
 *
 * Identities are **deterministic**: the owner key is keccak256(seed:counter) and
 * the deploy salt is the counter, so a fresh orchestrator process replays the
 * exact same Smart Account addresses every run — the same reproducibility the
 * mock adapter gives, but backed by real keys + a real ERC-1271 signer. The
 * owner keys hold NO funds (Option A: USDC stays in the root Smart Account and
 * moves only via delegation redemption), so deterministic derivation is safe.
 *
 * In-memory + single-process — same lifetime as the mission store. Override the
 * seed via AGENT_KEY_SEED (keep it out of git if you want unguessable addresses).
 */

import { keccak256, stringToBytes, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  Implementation,
  toMetaMaskSmartAccount,
  type MetaMaskSmartAccount,
} from "@metamask/delegation-toolkit";
import type { Address } from "@authorityos/shared";

/** Counter → 32-byte CREATE2 deploy salt (deterministic, distinct per agent). */
const saltFor = (counter: number): Hex =>
  `0x${counter.toString(16).padStart(64, "0")}`;

export class AgentKeystore {
  private n = 0;
  /** SA address (lowercased) → Smart Account, so the DelegationPort can sign as an agent. */
  private readonly byAddress = new Map<string, MetaMaskSmartAccount>();

  /**
   * @param client viem public client (the chain's RPC) — `toMetaMaskSmartAccount`
   *   uses it to derive the counterfactual address. Built once in `createPorts()`
   *   and shared with the future DelegationPort.
   */
  constructor(
    private readonly client: PublicClient,
    private readonly seed = process.env.AGENT_KEY_SEED ?? "authorityos-demo",
  ) {}

  /**
   * Derive + retain the next deterministic agent Smart Account (counterfactual).
   * Async because `toMetaMaskSmartAccount` resolves the account's counterfactual
   * address from chain state.
   */
  async create(): Promise<MetaMaskSmartAccount> {
    const counter = this.n++;
    const privateKey = keccak256(stringToBytes(`${this.seed}:${counter}`)) as Hex;
    const owner = privateKeyToAccount(privateKey);
    const account = await toMetaMaskSmartAccount({
      client: this.client,
      implementation: Implementation.Hybrid,
      // Hybrid deploy params: [owner EOA, p256 keyIds[], p256 xs[], p256 ys[]].
      // Owner-only (no passkeys), so the three WebAuthn arrays are empty.
      deployParams: [owner.address, [], [], []],
      deploySalt: saltFor(counter),
      signer: { account: owner },
    });
    this.byAddress.set(account.address.toLowerCase(), account);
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

  /** Number of identities minted — handy for tests/diagnostics. */
  get size(): number {
    return this.byAddress.size;
  }
}
