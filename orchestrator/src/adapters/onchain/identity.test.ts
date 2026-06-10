import { describe, expect, it } from "vitest";
import { createPublicClient, http, isAddress, getAddress, type Hex, type PublicClient } from "viem";
import { baseSepolia } from "viem/chains";
import {
  createDelegation,
  getSmartAccountsEnvironment,
  ROOT_AUTHORITY,
} from "@metamask/smart-accounts-kit";
import { AgentKeystore } from "./keystore.js";
import { RealIdentityAdapter } from "./identity.js";

// Counterfactual SA address derivation + EIP-712 delegation signing are LOCAL
// (CREATE2 + the Hybrid owner signature), so these tests need no live RPC — the
// client just carries the chain/transport `toMetaMaskSmartAccount` expects.
const client = createPublicClient({ chain: baseSepolia, transport: http() }) as PublicClient;
const newKeystore = (seed: string) => new AgentKeystore(client, seed);

const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex; // Base Sepolia

describe("AgentKeystore", () => {
  it("mints valid, checksummed counterfactual Smart Account addresses", async () => {
    const sa = await newKeystore("test-seed").create();
    expect(isAddress(sa.address)).toBe(true);
    expect(getAddress(sa.address)).toBe(sa.address); // already checksummed
  });

  it("is deterministic: same seed → same SA address sequence (demo reproducibility)", async () => {
    const seq = async (seed: string) => {
      const ks = newKeystore(seed);
      return [(await ks.create()).address, (await ks.create()).address, (await ks.create()).address];
    };
    expect(await seq("authorityos-demo")).toEqual(await seq("authorityos-demo"));
  });

  it("a different seed yields a different SA", async () => {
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

  it("mints a REAL ERC-1271 signer: the retained SA can signDelegation", async () => {
    const ks = newKeystore("test-seed");
    const agent = await ks.create();
    const sub = await ks.create();
    // The agent redelegates a USDC-capped subset to its sub-agent and signs it
    // as the delegator (ERC-1271). A 65-byte ECDSA sig (132 hex chars) proves the
    // retained account is a working signer — this is what an EOA could NOT do
    // redemption-safely (no contract code → isValidSignature reverts).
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
