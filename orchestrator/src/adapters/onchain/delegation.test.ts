import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  http,
  isHex,
  type Hex,
  type PublicClient,
} from "viem";
import { baseSepolia } from "viem/chains";
import { AgentKeystore } from "./keystore.js";
import { RealDelegationAdapter } from "./delegation.js";
import { OneShotRelayClient } from "./oneshot.js";
import type { Delegation } from "@authorityos/shared";

// Counterfactual SA derivation + EIP-712 signing are LOCAL (CREATE2 + the Hybrid
// owner signature), so these need no live RPC — the client just carries the
// chain/transport `toMetaMaskSmartAccount` expects.
const client = createPublicClient({ chain: baseSepolia, transport: http() }) as PublicClient;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex; // Base Sepolia

const config = {
  chainId: baseSepolia.id,
  tokenAddress: USDC,
  delegationMethodId: "method-abc",
};

/** A 1Shot relay whose fetch is faked — no network. */
function fakeRelay(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = url.toString();
    calls.push({ url: u, init: init ?? {} });
    return handler(u, init ?? {});
  }) as unknown as typeof fetch;
  const relay = new OneShotRelayClient({
    apiKey: "k",
    apiSecret: "s",
    baseUrl: "https://api.1shotapi.test/v0",
    fetchImpl,
  });
  return { relay, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** Token endpoint then execute endpoint — the two POSTs a revoke makes. */
function tokenThenExecute(executionId: string) {
  return (url: string) =>
    url.endsWith("/token")
      ? json({ access_token: "jwt", expires_in: 3600 })
      : json({ id: executionId });
}

/** A domain Delegation carrying the on-chain ref (what the engine persists). */
function domainDelegation(ref: string | null): Delegation {
  return {
    id: "del_1",
    missionId: "m1",
    fromAgentId: "a0",
    toAgentId: "a1",
    status: "active",
    budgetCap: "50000000",
    caveats: [],
    delegationRef: ref,
    creationTxId: "tx1",
    revocationTxId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("RealDelegationAdapter — off-chain creation", () => {
  it("delegate() signs a REAL ERC-7710 delegation as the delegator SA (no tx, not mocked)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const child = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const receipt = await adapter.delegate({
      missionId: "m1",
      fromAddress: parent.address,
      toAddress: child.address,
      budgetCap: "50000000",
      caveats: [{ type: "budget-cap", description: "cap", value: "50000000" }],
    });

    // Real off-chain delegation: a genuine ref, no relayed tx (hash-less), not mocked.
    expect(isHex(receipt.delegationRef as Hex)).toBe(true);
    expect(receipt.tx).toMatchObject({
      kind: "delegation",
      status: "confirmed",
      hash: null,
      relayerRef: null,
      mocked: false,
    });
  });

  it("redelegate() tags the receipt as a redelegation tx", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const child = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const receipt = await adapter.redelegate({
      missionId: "m1",
      fromAddress: parent.address,
      toAddress: child.address,
      budgetCap: "20000000",
      caveats: [],
    });
    expect(receipt.tx.kind).toBe("redelegation");
    expect(receipt.tx.mocked).toBe(false);
  });

  it("MOCKS the edge when it does not control the delegator (the browser-signed root)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const child = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const receipt = await adapter.delegate({
      missionId: "m1",
      // a root address the keystore never minted → no server signer
      fromAddress: "0x1111111111111111111111111111111111111111",
      toAddress: child.address,
      budgetCap: "50000000",
      caveats: [],
    });
    expect(receipt.tx.mocked).toBe(true);
    expect(receipt.delegationRef).toMatch(/^mocked:/);
  });
});

describe("RealDelegationAdapter — revoke (1Shot relay)", () => {
  it("relays disableDelegation and returns a submitted receipt with the execution id", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const child = await keystore.create();
    const { relay, calls } = fakeRelay(tokenThenExecute("exec-777"));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    // Sign first so the adapter retains the delegation under its ref.
    const created = await adapter.delegate({
      missionId: "m1",
      fromAddress: parent.address,
      toAddress: child.address,
      budgetCap: "50000000",
      caveats: [],
    });

    const tx = await adapter.revoke({
      missionId: "m1",
      delegation: domainDelegation(created.delegationRef),
    });

    expect(tx).toMatchObject({
      kind: "revocation",
      status: "submitted",
      hash: null,
      relayerRef: "exec-777", // webhook correlates on this
      mocked: false,
    });

    // It hit the configured method endpoint with the delegation struct as params.
    const exec = calls.find((c) => c.url.includes("/transactions/"))!;
    expect(exec.url).toBe(
      "https://api.1shotapi.test/v0/transactions/method-abc/execute",
    );
    const sentBody = JSON.parse(exec.init.body as string);
    expect(sentBody.params._delegation).toMatchObject({
      delegator: parent.address,
      delegate: child.address,
    });
    expect(sentBody.params._delegation.signature).toMatch(/^0x/);
  });

  it("MOCKS revocation for a delegation it never signed (no retained ref)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const { relay, calls } = fakeRelay(tokenThenExecute("exec-1"));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const tx = await adapter.revoke({
      missionId: "m1",
      delegation: domainDelegation("mocked:0xabc"),
    });
    expect(tx.mocked).toBe(true);
    expect(tx.kind).toBe("revocation");
    // No relay call made.
    expect(calls.length).toBe(0);
  });
});

describe("OneShotRelayClient", () => {
  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it("exchanges credentials for a bearer and reuses it across calls", async () => {
    let tokenCalls = 0;
    const fetchImpl = (async (url: string | URL) => {
      const u = url.toString();
      if (u.endsWith("/token")) {
        tokenCalls++;
        return json({ access_token: "jwt-1", expires_in: 3600 });
      }
      return json({ id: "exec-x" });
    }) as unknown as typeof fetch;
    const relay = new OneShotRelayClient({
      apiKey: "k",
      apiSecret: "s",
      baseUrl: "https://api.1shotapi.test/v0",
      fetchImpl,
    });

    await relay.executeMethod("m", { a: 1n });
    await relay.executeMethod("m", { a: 2n });
    expect(tokenCalls).toBe(1); // cached bearer

    // bigint params serialize as decimal strings (uint-safe).
    // (verified indirectly: no JSON.stringify throw on the bigint above)
  });

  it("throws a clear error on a non-2xx execute", async () => {
    const fetchImpl = (async (url: string | URL) =>
      url.toString().endsWith("/token")
        ? json({ access_token: "jwt", expires_in: 3600 })
        : new Response("nope", { status: 500 })) as unknown as typeof fetch;
    const relay = new OneShotRelayClient({
      apiKey: "k",
      apiSecret: "s",
      baseUrl: "https://api.1shotapi.test/v0",
      fetchImpl,
    });
    await expect(relay.executeMethod("m", {})).rejects.toThrow(/HTTP 500/);
  });
});
