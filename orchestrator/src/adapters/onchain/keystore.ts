/**
 * AgentKeystore — the real on-chain identities the orchestrator controls.
 *
 * Each non-root agent acts as its own account (the ERC-7710 *delegate*). This
 * keystore mints and RETAINS those keypairs so:
 *   - the real IdentityPort can hand the engine an agent address, and
 *   - the real DelegationPort (next) can later sign *as* an agent when it
 *     redelegates a subset of authority to a sub-agent (server-side signing).
 *
 * Keys are **deterministic**, derived from a seed + counter (keccak256), so a
 * fresh orchestrator process replays the exact same agent addresses every run —
 * the same reproducibility the mock adapter gives, but with REAL secp256k1 keys
 * that can actually sign. These are throwaway testnet delegate keys that hold NO
 * funds (Option A: USDC stays in the root Smart Account and moves only via
 * delegation redemption), so deterministic derivation is safe here.
 *
 * In-memory + single-process — same lifetime as the mission store. Override the
 * seed via AGENT_KEY_SEED (keep it out of git if you want unguessable addresses).
 */

import { keccak256, stringToBytes, type Hex } from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Address } from "@authorityos/shared";

export class AgentKeystore {
  private n = 0;
  /** address (lowercased) → account, so the DelegationPort can sign as an agent. */
  private readonly byAddress = new Map<string, PrivateKeyAccount>();

  constructor(private readonly seed = process.env.AGENT_KEY_SEED ?? "authorityos-demo") {}

  /** Derive the next deterministic agent account and retain it. */
  create(): PrivateKeyAccount {
    const privateKey = keccak256(stringToBytes(`${this.seed}:${this.n++}`)) as Hex;
    const account = privateKeyToAccount(privateKey);
    this.byAddress.set(account.address.toLowerCase(), account);
    return account;
  }

  /** The retained account for an address (case-insensitive), or undefined. */
  get(address: Address): PrivateKeyAccount | undefined {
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
