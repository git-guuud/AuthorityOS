import { afterEach, describe, expect, it, vi } from "vitest";
import { toSignedDelegationWire } from "./rootDelegation";
import { postRootDelegation, ORCHESTRATOR_URL } from "./orchestrator";
import type { SignedDelegationWire } from "@authorityos/shared";

describe("toSignedDelegationWire", () => {
  it("flattens a toolkit delegation + signature into the wire form", () => {
    const delegation = {
      delegate: "0xManager0000000000000000000000000000beef" as `0x${string}`,
      delegator: "0xRoot00000000000000000000000000000000cafe" as `0x${string}`,
      authority:
        "0x0000000000000000000000000000000000000000000000000000000000000000" as `0x${string}`,
      caveats: [
        {
          enforcer: "0xEnforcer000000000000000000000000000000aa" as `0x${string}`,
          terms: "0xdeadbeef" as `0x${string}`,
          args: "0x" as `0x${string}`,
        },
      ],
      salt: "0x" as `0x${string}`,
    };
    const sig = "0xsignature" as `0x${string}`;

    const wire = toSignedDelegationWire(delegation, sig);

    expect(wire).toEqual<SignedDelegationWire>({
      delegate: delegation.delegate,
      delegator: delegation.delegator,
      authority: delegation.authority,
      caveats: [{ enforcer: delegation.caveats[0].enforcer, terms: "0xdeadbeef", args: "0x" }],
      salt: "0x",
      signature: "0xsignature",
    });
  });
});

describe("postRootDelegation", () => {
  afterEach(() => vi.restoreAllMocks());

  const wire: SignedDelegationWire = {
    delegate: "0xb",
    delegator: "0xa",
    authority: "0x0",
    caveats: [],
    salt: "0x",
    signature: "0xsig",
  };

  it("POSTs the signed delegation to the mission's root-delegation endpoint", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, delegationRef: "0xref" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRootDelegation("mission_42", wire);

    expect(res).toEqual({ ok: true, delegationRef: "0xref" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${ORCHESTRATOR_URL}/missions/mission_42/root-delegation`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual(wire);
  });

  it("throws the orchestrator's error on a non-2xx response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "delegate does not match the minted Manager" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(postRootDelegation("m1", wire)).rejects.toThrow(
      /delegate does not match/,
    );
  });
});
