import { describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  http,
  isAddress,
  getAddress,
  type Hex,
  type PublicClient,
  type SignedAuthorization,
} from "viem";
import { baseSepolia } from "viem/chains";
import {
  createDelegation,
  getSmartAccountsEnvironment,
  ROOT_AUTHORITY,
} from "@metamask/smart-accounts-kit";
import type { Address } from "@authorityos/shared";
import { AgentKeystore, type UpgradeSponsor } from "./keystore.js";
import { RealIdentityAdapter } from "./identity.js";

const ENV = getSmartAccountsEnvironment(baseSepolia.id);
const STATELESS_7702_IMPL = ENV.implementations.EIP7702StatelessDeleGatorImpl as Hex;
/** The on-chain code an EOA carries once it delegates to `impl` (EIP-7702). */
const delegatedCode = (impl: Hex): Hex => `0xef0100${impl.slice(2).toLowerCase()}` as Hex;

/**
 * A fake {@link UpgradeSponsor}: records the authorizations it's asked to submit
 * and hands back a canned tx hash, so the keystore's upgrade logic (which *signs*
 * the 7702 authorization) is verifiable offline. Stateful, modelling real RPC
 * propagation: `getCode` returns the 7702 delegation only AFTER `submitUpgrade`
 * (so the keystore's post-upgrade visibility poll resolves), or from the start
 * when constructed `alreadyUpgraded` (idempotency).
 */
class FakeSponsor implements UpgradeSponsor {
  submitted: Array<{ authorization: SignedAuthorization; authority: Address }> = [];
  private hasCode: boolean;
  constructor(alreadyUpgraded = false) {
    this.hasCode = alreadyUpgraded;
  }
  async getCode(): Promise<Hex | undefined> {
    return this.hasCode ? delegatedCode(STATELESS_7702_IMPL) : undefined;
  }
  async getNonce(): Promise<number> {
    return 0;
  }
  async submitUpgrade(
    authorization: SignedAuthorization,
    authority: Address,
  ): Promise<Hex> {
    this.submitted.push({ authorization, authority });
    this.hasCode = true; // the just-mined upgrade becomes visible (propagation)
    return "0xUPGRADEHASH" as Hex;
  }
}

// EIP-7702 account derivation (address = the owner EOA) + EIP-712 delegation
// signing are LOCAL (a private key + the owner signature), so these tests need no
// live RPC — the client just carries the chain/transport `toMetaMaskSmartAccount`
// expects.
const client = createPublicClient({ chain: baseSepolia, transport: http() }) as PublicClient;
const newKeystore = (seed: string) => new AgentKeystore(client, seed);

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex; // Base Sepolia

describe("AgentKeystore", () => {
  it("mints valid, checksummed 7702 account addresses", async () => {
    const sa = await newKeystore("test-seed").create();
    expect(isAddress(sa.address)).toBe(true);
    expect(getAddress(sa.address)).toBe(sa.address); // already checksummed
  });

  it("is deterministic: same seed → same address sequence (demo reproducibility)", async () => {
    const seq = async (seed: string) => {
      const ks = newKeystore(seed);
      return [(await ks.create()).address, (await ks.create()).address, (await ks.create()).address];
    };
    expect(await seq("authorityos-demo")).toEqual(await seq("authorityos-demo"));
  });

  it("a different seed yields a different account", async () => {
    const a = (await newKeystore("seed-a").create()).address;
    const b = (await newKeystore("seed-b").create()).address;
    expect(a).not.toBe(b);
  });

  it("each create() is a fresh, unique identity", async () => {
    const ks = newKeystore("test-seed");
    const addrs = [(await ks.create()).address, (await ks.create()).address, (await ks.create()).address];
    expect(new Set(addrs).size).toBe(3);
    expect(ks.size).toBe(3);
  });

  it("retains accounts: get()/controls() resolve a minted address (case-insensitive)", async () => {
    const ks = newKeystore("test-seed");
    const sa = await ks.create();
    expect(ks.controls(sa.address)).toBe(true);
    expect(ks.get(sa.address)?.address).toBe(sa.address);
    // lowercased lookup still resolves
    expect(ks.get(sa.address.toLowerCase() as `0x${string}`)?.address).toBe(sa.address);
    expect(ks.controls("0x0000000000000000000000000000000000000000")).toBe(false);
  });

  it("mints a REAL ERC-1271 signer: the retained account can signDelegation", async () => {
    const ks = newKeystore("test-seed");
    const agent = await ks.create();
    const sub = await ks.create();
    // The agent redelegates a USDC-capped subset to its sub-agent and signs it as
    // the delegator. A 65-byte ECDSA sig (132 hex chars) proves the retained
    // account is a working signer. Signing is off-chain (no code needed); for the
    // redemption-time ERC-1271 check to pass the agent's EOA must first be
    // upgraded to the 7702 DeleGator (keystore.ensureUpgraded — tested below).
    const delegation = createDelegation({
      environment: getSmartAccountsEnvironment(baseSepolia.id),
      from: agent.address,
      to: sub.address,
      scope: { type: "erc20TransferAmount", tokenAddress: USDC, maxAmount: 20_000_000n },
    });
    const signature = await ks.get(agent.address)!.signDelegation({ delegation });
    expect(signature.length).toBe(132); // 0x + 65 bytes
    expect(delegation.authority).toBe(ROOT_AUTHORITY);
  });
});

describe("RealIdentityAdapter", () => {
  it("mints a real agent identity backed by a retained Smart Account signer", async () => {
    const ks = newKeystore("test-seed");
    const adapter = new RealIdentityAdapter(ks);
    const { address } = await adapter.createAgentIdentity();
    expect(isAddress(address)).toBe(true);
    // The keystore retains the SA, so the DelegationPort can later sign as it.
    expect(ks.controls(address)).toBe(true);
  });

  it("hands out a distinct identity per call", async () => {
    const adapter = new RealIdentityAdapter(newKeystore("test-seed"));
    const a = await adapter.createAgentIdentity();
    const b = await adapter.createAgentIdentity();
    expect(a.address).not.toBe(b.address);
  });
});

describe("AgentKeystore.ensureUpgraded (EIP-7702 on-chain upgrade)", () => {
  it("signs an authorization to the 7702 DeleGator and submits it via the sponsor", async () => {
    const sponsor = new FakeSponsor(); // getCode() → undefined: not yet upgraded
    const ks = new AgentKeystore(client, "upgrade-seed", sponsor);
    const agent = await ks.create();

    const result = await ks.ensureUpgraded(agent.address);

    expect(result).toEqual({ upgraded: true, txHash: "0xUPGRADEHASH" });
    expect(sponsor.submitted).toHaveLength(1);
    const { authorization, authority } = sponsor.submitted[0]!;
    // Authorization is signed by the agent's own key, targets the canonical 7702
    // DeleGator implementation, on the right chain — exactly the upgrade the
    // facilitator demands. The tx authority is the agent's EOA.
    expect(authorization.address.toLowerCase()).toBe(STATELESS_7702_IMPL.toLowerCase());
    expect(authorization.chainId).toBe(baseSepolia.id);
    expect((authorization.r as string).length).toBe(66); // a real ECDSA signature
    expect(authority.toLowerCase()).toBe(agent.address.toLowerCase());
  });

  it("is idempotent: skips an EOA already delegated to the 7702 DeleGator", async () => {
    const sponsor = new FakeSponsor(true); // already upgraded
    const ks = new AgentKeystore(client, "upgrade-seed", sponsor);
    const agent = await ks.create();

    const result = await ks.ensureUpgraded(agent.address);

    expect(result).toEqual({ upgraded: false, txHash: null });
    expect(sponsor.submitted).toHaveLength(0); // no second upgrade tx
  });

  it("throws for an address the keystore does not control", async () => {
    const ks = new AgentKeystore(client, "upgrade-seed", new FakeSponsor());
    await expect(
      ks.ensureUpgraded("0x000000000000000000000000000000000000dead"),
    ).rejects.toThrow(/not a controlled account/i);
  });

  it("warns and no-ops when no gas sponsor is configured (offline / unfunded)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const ks = newKeystore("upgrade-seed"); // no sponsor
    const agent = await ks.create();

    const result = await ks.ensureUpgraded(agent.address);

    expect(result).toEqual({ upgraded: false, txHash: null });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no gas sponsor/i));
    warn.mockRestore();
  });
});
