import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPublicClient,
  http,
  isHex,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import { baseSepolia } from "viem/chains";
import {
  createDelegation,
  getDeleGatorEnvironment,
  ROOT_AUTHORITY,
} from "@metamask/delegation-toolkit";
import {
  decodePermissionContexts,
  getDelegationHashOffchain,
} from "@metamask/delegation-toolkit/utils";
import { AgentKeystore } from "./keystore.js";
import { RealDelegationAdapter, isRootDelegationSink } from "./delegation.js";
import { OneShotRelayClient } from "./oneshot.js";
import type { Delegation, SignedDelegationWire } from "@authorityos/shared";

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
    sleep: async () => {}, // instant backoff under test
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

describe("RealDelegationAdapter — buildRedemption (x402 PaymentPort source)", () => {
  it("encodes the buyer's inbound delegation as a permission context", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const buyer = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    // The agent must hold a delegation before it can redeem one to pay.
    await adapter.delegate({
      missionId: "m1",
      fromAddress: parent.address,
      toAddress: buyer.address,
      budgetCap: "50000000",
      caveats: [],
    });

    const redemption = await adapter.buildRedemption({
      buyerAddress: buyer.address,
      amount: 500000n,
      asset: USDC,
      payTo: "0x1111111111111111111111111111111111111111",
    });

    // Real toolkit output: the DelegationManager + the delegator whose funds move,
    // and a non-empty ABI-encoded permission context.
    expect(redemption.delegationManager).toBe(
      getDeleGatorEnvironment(baseSepolia.id).DelegationManager,
    );
    expect(redemption.delegator.toLowerCase()).toBe(parent.address.toLowerCase());
    expect(isHex(redemption.permissionContext)).toBe(true);
    expect(redemption.permissionContext.length).toBeGreaterThan(2);
  });

  it("throws for a buyer that was never delegated to (nothing to redeem)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    await expect(
      adapter.buildRedemption({
        buyerAddress: "0x9999999999999999999999999999999999999999",
        amount: 1n,
        asset: USDC,
        payTo: "0x1111111111111111111111111111111111111111",
      }),
    ).rejects.toThrow(/no delegation held/i);
  });

  it("redeems a browser-ingested root delegation by delegate address", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);
    const { wire } = await signedRootWire({ managerAddress: manager.address });

    adapter.ingestSignedRootDelegation(wire);
    const redemption = await adapter.buildRedemption({
      buyerAddress: manager.address,
      amount: 1n,
      asset: USDC,
      payTo: "0x1111111111111111111111111111111111111111",
    });
    expect(redemption.delegator.toLowerCase()).toBe(wire.delegator.toLowerCase());
    expect(isHex(redemption.permissionContext)).toBe(true);
  });

  it("parent-chains a 3-level tree so a leaf's redemption traces back to the root", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const specialist = await keystore.create();
    const sub = await keystore.create();
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    // root → manager (browser-signed, ROOT_AUTHORITY), then two server-signed,
    // narrowing edges: manager → specialist → sub.
    const { wire, rootAddress } = await signedRootWire({
      managerAddress: manager.address,
      maxAmount: 50_000_000n,
    });
    adapter.ingestSignedRootDelegation(wire);
    await adapter.delegate({
      missionId: "m1",
      fromAddress: manager.address,
      toAddress: specialist.address,
      budgetCap: "20000000",
      caveats: [],
    });
    await adapter.redelegate({
      missionId: "m1",
      fromAddress: specialist.address,
      toAddress: sub.address,
      budgetCap: "5000000",
      caveats: [],
    });

    const redemption = await adapter.buildRedemption({
      buyerAddress: sub.address,
      amount: 1_000_000n,
      asset: USDC,
      payTo: "0x1111111111111111111111111111111111111111",
    });

    // The leaf's permission context is the FULL chain, ordered leaf → root.
    const [decoded] = decodePermissionContexts([redemption.permissionContext]);
    const chain = decoded ?? [];
    expect(chain).toHaveLength(3);

    const [leaf, mid, rootLink] = chain as [
      (typeof chain)[number],
      (typeof chain)[number],
      (typeof chain)[number],
    ];
    // Edge identities, leaf → root.
    expect(leaf.delegate.toLowerCase()).toBe(sub.address.toLowerCase());
    expect(leaf.delegator.toLowerCase()).toBe(specialist.address.toLowerCase());
    expect(mid.delegate.toLowerCase()).toBe(specialist.address.toLowerCase());
    expect(mid.delegator.toLowerCase()).toBe(manager.address.toLowerCase());
    expect(rootLink.delegate.toLowerCase()).toBe(manager.address.toLowerCase());
    expect(rootLink.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());

    // Only the root link is a ROOT_AUTHORITY grant; the others chain to their
    // parent (authority = hash(parent)) — the true-redelegation invariant.
    expect(rootLink.authority).toBe(ROOT_AUTHORITY);
    expect(mid.authority).toBe(getDelegationHashOffchain(rootLink));
    expect(leaf.authority).toBe(getDelegationHashOffchain(mid));

    // Funds move from the ROOT of the chain, not the immediate parent.
    expect(redemption.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());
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

/**
 * Build a genuine browser-signed root → manager delegation wire. We mint the
 * "root" Smart Account in a SEPARATE keystore (so the adapter under test does NOT
 * control it — exactly like the user's browser SA) and sign with it.
 */
async function signedRootWire(opts: {
  rootSeed?: string;
  managerAddress: Hex;
  maxAmount?: bigint;
}): Promise<{ wire: SignedDelegationWire; rootAddress: Hex }> {
  const signerKeystore = new AgentKeystore(client, opts.rootSeed ?? "browser-root");
  const rootSA = await signerKeystore.create();
  const environment = getDeleGatorEnvironment(baseSepolia.id);
  const delegation = createDelegation({
    environment,
    from: rootSA.address,
    to: opts.managerAddress,
    scope: {
      type: "erc20TransferAmount",
      tokenAddress: USDC,
      maxAmount: opts.maxAmount ?? 50_000_000n,
    },
  });
  const signature = await rootSA.signDelegation({ delegation });
  const wire: SignedDelegationWire = {
    delegate: delegation.delegate,
    delegator: delegation.delegator,
    authority: delegation.authority,
    caveats: delegation.caveats.map((c) => ({
      enforcer: c.enforcer,
      terms: c.terms,
      args: c.args,
    })),
    salt: delegation.salt.toString(),
    signature,
  };
  return { wire, rootAddress: rootSA.address };
}

describe("RealDelegationAdapter — Option A (browser-signed root delegation)", () => {
  it("delegate() on an ingested edge returns the REAL pre-signed grant (not mocked)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { wire, rootAddress } = await signedRootWire({
      managerAddress: manager.address,
    });
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const { delegationRef } = adapter.ingestSignedRootDelegation(wire);
    expect(delegationRef).toBe(keccak256(wire.signature as Hex));

    // The engine still calls delegate() for the root → Manager edge; with the
    // ingested signature it resolves to the REAL grant instead of the mock.
    const receipt = await adapter.delegate({
      missionId: "m1",
      fromAddress: rootAddress, // the browser root the keystore does NOT control
      toAddress: manager.address,
      budgetCap: "50000000",
      caveats: [],
    });

    expect(receipt.delegationRef).toBe(delegationRef);
    expect(receipt.tx).toMatchObject({ kind: "delegation", hash: null, mocked: false });
  });

  it("revoke() relays disableDelegation for an ingested root delegation", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { wire } = await signedRootWire({ managerAddress: manager.address });
    const { relay, calls } = fakeRelay(tokenThenExecute("exec-root"));
    const adapter = new RealDelegationAdapter(keystore, relay, config);

    const { delegationRef } = adapter.ingestSignedRootDelegation(wire);
    const tx = await adapter.revoke({
      missionId: "m1",
      delegation: domainDelegation(delegationRef),
    });

    expect(tx).toMatchObject({ kind: "revocation", relayerRef: "exec-root", mocked: false });
    const exec = calls.find((c) => c.url.includes("/transactions/"))!;
    const sentBody = JSON.parse(exec.init.body as string);
    expect(sentBody.params._delegation).toMatchObject({
      delegator: wire.delegator,
      delegate: wire.delegate,
    });
  });

  it("isRootDelegationSink: the real adapter is a sink, a mock object is not", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const { relay } = fakeRelay(() => json({}));
    const adapter = new RealDelegationAdapter(keystore, relay, config);
    expect(isRootDelegationSink(adapter)).toBe(true);
    expect(isRootDelegationSink({ delegate: () => {} })).toBe(false);
    expect(isRootDelegationSink(null)).toBe(false);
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
      sleep: async () => {},
    });

    await relay.executeMethod("m", { a: 1n });
    await relay.executeMethod("m", { a: 2n });
    expect(tokenCalls).toBe(1); // cached bearer

    // bigint params serialize as decimal strings (uint-safe).
    // (verified indirectly: no JSON.stringify throw on the bigint above)
  });

  it("throws a clear error on a non-2xx execute (after exhausting retries on 5xx)", async () => {
    const fetchImpl = (async (url: string | URL) =>
      url.toString().endsWith("/token")
        ? json({ access_token: "jwt", expires_in: 3600 })
        : new Response("nope", { status: 500 })) as unknown as typeof fetch;
    const relay = new OneShotRelayClient({
      apiKey: "k",
      apiSecret: "s",
      baseUrl: "https://api.1shotapi.test/v0",
      fetchImpl,
      sleep: async () => {},
    });
    await expect(relay.executeMethod("m", {})).rejects.toThrow(/HTTP 500/);
  });

  /** Count execute POSTs; token always succeeds. */
  function countingFetch(executeHandler: (n: number) => Response) {
    let executeCalls = 0;
    const fetchImpl = (async (url: string | URL) => {
      if (url.toString().endsWith("/token")) {
        return json({ access_token: "jwt", expires_in: 3600 });
      }
      return executeHandler(++executeCalls);
    }) as unknown as typeof fetch;
    return { fetchImpl, executeCalls: () => executeCalls };
  }

  function relayWith(fetchImpl: typeof fetch, maxAttempts = 3) {
    return new OneShotRelayClient({
      apiKey: "k",
      apiSecret: "s",
      baseUrl: "https://api.1shotapi.test/v0",
      fetchImpl,
      sleep: async () => {},
      maxAttempts,
    });
  }

  it("retries a transient 5xx and succeeds on a later attempt", async () => {
    const { fetchImpl, executeCalls } = countingFetch((n) =>
      n < 3 ? new Response("busy", { status: 503 }) : json({ id: "exec-ok" }),
    );
    const exec = await relayWith(fetchImpl).executeMethod("m", {});
    expect(exec.executionId).toBe("exec-ok");
    expect(executeCalls()).toBe(3); // two 503s, then success
  });

  it("retries a thrown network error and succeeds on a later attempt", async () => {
    const { fetchImpl, executeCalls } = countingFetch((n) => {
      if (n < 2) throw new Error("ECONNRESET");
      return json({ id: "exec-net" });
    });
    const exec = await relayWith(fetchImpl).executeMethod("m", {});
    expect(exec.executionId).toBe("exec-net");
    expect(executeCalls()).toBe(2);
  });

  it("does NOT retry a 4xx (permanent client error) — fails fast", async () => {
    const { fetchImpl, executeCalls } = countingFetch(
      () => new Response("bad params", { status: 400 }),
    );
    await expect(relayWith(fetchImpl).executeMethod("m", {})).rejects.toThrow(/HTTP 400/);
    expect(executeCalls()).toBe(1); // no retry on 4xx
  });

  it("gives up after maxAttempts of transient failures", async () => {
    const { fetchImpl, executeCalls } = countingFetch(
      () => new Response("busy", { status: 502 }),
    );
    await expect(relayWith(fetchImpl, 3).executeMethod("m", {})).rejects.toThrow(/HTTP 502/);
    expect(executeCalls()).toBe(3);
  });

  it("sends a stable Idempotency-Key, identical across retries and per-body", async () => {
    const keys: string[] = [];
    let n = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (url.toString().endsWith("/token")) {
        return json({ access_token: "jwt", expires_in: 3600 });
      }
      const key = (init?.headers as Record<string, string> | undefined)?.["Idempotency-Key"];
      keys.push(key ?? "<missing>");
      n++;
      // First call: one 503 then success → the retry must reuse the key.
      return n < 2 ? new Response("busy", { status: 503 }) : json({ id: "ok" });
    }) as unknown as typeof fetch;
    const relay = relayWith(fetchImpl);

    await relay.executeMethod("m", { a: 1n });
    await relay.executeMethod("m", { a: 2n }); // different body → different key

    // keys[0] and keys[1] are the retry of the same call → identical.
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/); // sha256 hex
    // keys[2] is a distinct logical call (different params) → different key.
    expect(keys[2]).not.toBe(keys[0]);
  });
});
