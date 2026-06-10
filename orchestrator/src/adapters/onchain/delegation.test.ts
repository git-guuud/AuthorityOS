import { describe, expect, it } from "vitest";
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
import type { Delegation, SignedDelegationWire } from "@authorityos/shared";

// Counterfactual SA derivation + EIP-712 signing are LOCAL (CREATE2 + the Hybrid
// owner signature), so these need no live RPC — the client just carries the
// chain/transport `toMetaMaskSmartAccount` expects.
const client = createPublicClient({ chain: baseSepolia, transport: http() }) as PublicClient;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex; // Base Sepolia

const config = {
  chainId: baseSepolia.id,
  tokenAddress: USDC,
};

/** A domain Delegation carrying the off-chain ref (what the engine persists). */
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
    const adapter = new RealDelegationAdapter(keystore, config);

    const receipt = await adapter.delegate({
      missionId: "m1",
      fromAddress: parent.address,
      toAddress: child.address,
      budgetCap: "50000000",
      caveats: [{ type: "budget-cap", description: "cap", value: "50000000" }],
    });

    // Real off-chain delegation: a genuine ref, no tx (hash-less), not mocked.
    expect(isHex(receipt.delegationRef as Hex)).toBe(true);
    expect(receipt.tx).toMatchObject({
      kind: "delegation",
      status: "confirmed",
      hash: null,
      mocked: false,
    });
  });

  it("redelegate() tags the receipt as a redelegation tx", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const child = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);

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
    const adapter = new RealDelegationAdapter(keystore, config);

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
    const adapter = new RealDelegationAdapter(keystore, config);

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
    const adapter = new RealDelegationAdapter(keystore, config);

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
    const adapter = new RealDelegationAdapter(keystore, config);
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
    const adapter = new RealDelegationAdapter(keystore, config);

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

describe("RealDelegationAdapter — revoke (off-chain teardown)", () => {
  it("tears down a held delegation off-chain: confirmed, not mocked, no hash", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const parent = await keystore.create();
    const child = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);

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

    // A real off-chain authority teardown — no relayed tx, so no hash.
    expect(tx).toMatchObject({
      kind: "revocation",
      status: "confirmed",
      hash: null,
      mocked: false,
    });

    // The grant is gone: the child can no longer redeem it to pay.
    await expect(
      adapter.buildRedemption({
        buyerAddress: child.address,
        amount: 1n,
        asset: USDC,
        payTo: "0x1111111111111111111111111111111111111111",
      }),
    ).rejects.toThrow(/no delegation held/i);
  });

  it("MOCKS revocation for a delegation it never held (no retained ref)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const adapter = new RealDelegationAdapter(keystore, config);

    const tx = await adapter.revoke({
      missionId: "m1",
      delegation: domainDelegation("mocked:0xabc"),
    });
    expect(tx.mocked).toBe(true);
    expect(tx.kind).toBe("revocation");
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
    const adapter = new RealDelegationAdapter(keystore, config);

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

  it("revoke() tears down an ingested root delegation off-chain", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { wire } = await signedRootWire({ managerAddress: manager.address });
    const adapter = new RealDelegationAdapter(keystore, config);

    const { delegationRef } = adapter.ingestSignedRootDelegation(wire);
    const tx = await adapter.revoke({
      missionId: "m1",
      delegation: domainDelegation(delegationRef),
    });

    expect(tx).toMatchObject({ kind: "revocation", status: "confirmed", mocked: false });
    // The ingested root grant is discarded → no longer redeemable.
    await expect(
      adapter.buildRedemption({
        buyerAddress: manager.address,
        amount: 1n,
        asset: USDC,
        payTo: "0x1111111111111111111111111111111111111111",
      }),
    ).rejects.toThrow(/no delegation held/i);
  });

  it("isRootDelegationSink: the real adapter is a sink, a mock object is not", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const adapter = new RealDelegationAdapter(keystore, config);
    expect(isRootDelegationSink(adapter)).toBe(true);
    expect(isRootDelegationSink({ delegate: () => {} })).toBe(false);
    expect(isRootDelegationSink(null)).toBe(false);
  });
});
