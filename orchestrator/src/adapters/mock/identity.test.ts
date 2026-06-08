import { describe, expect, it } from "vitest";
import { MockIdentityAdapter } from "./identity.js";

describe("MockIdentityAdapter (deterministic mock identities)", () => {
  it("mints well-formed, unique 20-byte addresses", async () => {
    const id = new MockIdentityAdapter();
    const a = await id.createAgentIdentity();
    const b = await id.createAgentIdentity();
    expect(a.address).toMatch(/^0x[0-9a-f]{40}$/);
    expect(a.address).not.toBe(b.address);
  });

  it("is reproducible: a fresh instance replays the same address sequence", async () => {
    const seq = async () => {
      const id = new MockIdentityAdapter();
      return [
        (await id.createAgentIdentity()).address,
        (await id.createAgentIdentity()).address,
        (await id.createAgentIdentity()).address,
      ];
    };
    expect(await seq()).toEqual(await seq());
  });

  it("derives distinct sequences from distinct seeds", async () => {
    const a = await new MockIdentityAdapter("seed-a").createAgentIdentity();
    const b = await new MockIdentityAdapter("seed-b").createAgentIdentity();
    expect(a.address).not.toBe(b.address);
  });
});
