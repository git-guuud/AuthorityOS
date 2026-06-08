import { describe, expect, it } from "vitest";
import { isAddress, getAddress, recoverMessageAddress } from "viem";
import { AgentKeystore } from "./keystore.js";
import { RealIdentityAdapter } from "./identity.js";

describe("AgentKeystore", () => {
  it("derives valid, checksummed EVM addresses", async () => {
    const ks = new AgentKeystore("test-seed");
    const a = ks.create();
    expect(isAddress(a.address)).toBe(true);
    expect(getAddress(a.address)).toBe(a.address); // already checksummed
  });

  it("is deterministic: same seed → same address sequence (demo reproducibility)", () => {
    const seq = (seed: string) => {
      const ks = new AgentKeystore(seed);
      return [ks.create().address, ks.create().address, ks.create().address];
    };
    expect(seq("authorityos-demo")).toEqual(seq("authorityos-demo"));
  });

  it("a different seed yields different keys", () => {
    const a = new AgentKeystore("seed-a").create().address;
    const b = new AgentKeystore("seed-b").create().address;
    expect(a).not.toBe(b);
  });

  it("each create() is a fresh, unique identity", () => {
    const ks = new AgentKeystore("test-seed");
    const addrs = [ks.create().address, ks.create().address, ks.create().address];
    expect(new Set(addrs).size).toBe(3);
    expect(ks.size).toBe(3);
  });

  it("retains keys: get()/controls() resolve a minted address (case-insensitive)", () => {
    const ks = new AgentKeystore("test-seed");
    const acct = ks.create();
    expect(ks.controls(acct.address)).toBe(true);
    expect(ks.get(acct.address)?.address).toBe(acct.address);
    // lowercased lookup still resolves
    expect(ks.get(acct.address.toLowerCase() as `0x${string}`)?.address).toBe(acct.address);
    expect(ks.controls("0x0000000000000000000000000000000000000000")).toBe(false);
  });

  it("mints REAL keys that can sign (recovered signer == address)", async () => {
    const ks = new AgentKeystore("test-seed");
    const acct = ks.create();
    const message = "authorityos: prove this is a real key";
    const signature = await acct.signMessage({ message });
    const recovered = await recoverMessageAddress({ message, signature });
    expect(recovered).toBe(acct.address);
  });
});

describe("RealIdentityAdapter", () => {
  it("mints a real agent identity backed by a retained, signable key", async () => {
    const ks = new AgentKeystore("test-seed");
    const adapter = new RealIdentityAdapter(ks);
    const { address } = await adapter.createAgentIdentity();
    expect(isAddress(address)).toBe(true);
    // The keystore retains the key, so the DelegationPort can later sign as it.
    expect(ks.controls(address)).toBe(true);
  });

  it("hands out a distinct identity per call", async () => {
    const adapter = new RealIdentityAdapter(new AgentKeystore("test-seed"));
    const a = await adapter.createAgentIdentity();
    const b = await adapter.createAgentIdentity();
    expect(a.address).not.toBe(b.address);
  });
});
