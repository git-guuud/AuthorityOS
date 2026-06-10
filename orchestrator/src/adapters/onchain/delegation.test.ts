import { describe, expect, it } from "vitest";
import {
  createPublicClient,
  custom,
  http,
  isHex,
  keccak256,
  type Hex,
  type PublicClient,
} from "viem";
import { baseSepolia } from "viem/chains";
import {
  createDelegation,
  getSmartAccountsEnvironment,
  ROOT_AUTHORITY,
} from "@metamask/smart-accounts-kit";
import {
  decodeDelegations,
  encodeDelegations,
  hashDelegation,
} from "@metamask/smart-accounts-kit/utils";
import { AgentKeystore, type UpgradeSponsor } from "./keystore.js";
import { RealDelegationAdapter, isRootDelegationSink } from "./delegation.js";
import type { Address, Delegation, RootGrantWire } from "@authorityos/shared";

/** Records the agent upgrades a {@link buildRedemption} triggers (none on-chain). */
class FakeSponsor implements UpgradeSponsor {
  upgraded: Address[] = [];
  /** Per-address: an EOA only looks upgraded once IT has been submitted (so a
   * multi-hop redemption upgrades every distinct intermediate, not just the first). */
  private readonly hasCode = new Set<string>();
  async getCode(address: Address): Promise<Hex | undefined> {
    // undefined until this address is submitted, then the 7702 designator — models
    // propagation so the keystore's post-upgrade visibility poll resolves at once.
    return this.hasCode.has(address.toLowerCase())
      ? (`0xef0100${STATELESS_7702_IMPL.slice(2).toLowerCase()}` as Hex)
      : undefined;
  }
  async getNonce(): Promise<number> {
    return 0;
  }
  async submitUpgrade(_authorization: unknown, authority: Address): Promise<Hex> {
    this.upgraded.push(authority);
    this.hasCode.add(authority.toLowerCase());
    return "0xUPGRADE" as Hex;
  }
}

// 7702 account derivation + EIP-712 delegation signing are LOCAL, so these need
// no live RPC — the client just carries the chain/transport
// `toMetaMaskSmartAccount` expects.
const client = createPublicClient({ chain: baseSepolia, transport: http() }) as PublicClient;

const STATELESS_7702_IMPL = getSmartAccountsEnvironment(baseSepolia.id)
  .implementations.EIP7702StatelessDeleGatorImpl as Hex;

/**
 * A public client that reports every account as an *upgraded* EIP-7702 DeleGator
 * (eth_getCode → the 7702 delegation designator). The x402 provider signs the
 * sub-hop via the smart-account `signTypedData`, which ERC-6492-wraps an account
 * it sees as undeployed — wrong for a 7702 account (it has no factory). In the
 * live flow `ensureUpgraded` puts the upgrade on-chain first, so the account looks
 * deployed and viem returns a plain ECDSA signature; this canned client models
 * that post-upgrade state offline (no network).
 */
const upgradedClient = () =>
  createPublicClient({
    chain: baseSepolia,
    transport: custom({
      async request({ method }) {
        switch (method) {
          case "eth_chainId":
            return `0x${baseSepolia.id.toString(16)}`;
          case "eth_getCode":
            return `0xef0100${STATELESS_7702_IMPL.slice(2).toLowerCase()}`;
          case "eth_getTransactionCount":
            return "0x0";
          default:
            throw new Error(`unexpected RPC ${method} in an offline test`);
        }
      },
    }),
  }) as PublicClient;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Hex; // Base Sepolia
const NETWORK = "eip155:84532";
const PAYTO = "0x1111111111111111111111111111111111111111" as Hex;
// A facilitator address the seller advertises in the 402 challenge — the Manager
// constrains its redeemer sub-hop to it (one of the real MetaMask facilitators).
const FACILITATOR = "0xB01caeA81234567890123456789012345678AbcD" as Hex;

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
  it("multi-hop: a specialist's redemption chains onto the 7715 root and roots at the user's EOA", async () => {
    const keystore = new AgentKeystore(upgradedClient(), "deleg-seed");
    const manager = await keystore.create();
    const specialist = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);
    const { wire, rootAddress } = rootGrantWire({ managerAddress: manager.address });

    // root EOA → Manager (ERC-7715); Manager → specialist (server-signed subset).
    adapter.ingestSignedRootDelegation(wire);
    await adapter.delegate({
      missionId: "m1",
      fromAddress: manager.address,
      toAddress: specialist.address,
      budgetCap: "20000000",
      caveats: [],
    });

    const redemption = await adapter.buildRedemption({
      buyerAddress: specialist.address,
      amount: 500_000n,
      asset: USDC,
      payTo: PAYTO,
      network: NETWORK,
      facilitatorAddresses: [FACILITATOR],
    });

    // The redemption is a 3-hop chain (leaf → root): the specialist→facilitator
    // sub-hop, the Manager→specialist grant, and the EOA→Manager 7715 root — one
    // continuous authority path, NOT a chain that stops at the Manager (step 5).
    const env = getSmartAccountsEnvironment(baseSepolia.id);
    const chain = decodeDelegations(redemption.permissionContext);
    expect(chain).toHaveLength(3);
    const [subHop, mgrToSpec, rootLink] = chain as [
      (typeof chain)[number],
      (typeof chain)[number],
      (typeof chain)[number],
    ];

    // The sub-hop is signed BY the specialist (the buyer) and chains onto its
    // inbound Manager→specialist grant; its redeemer is the facilitator.
    expect(subHop.delegator.toLowerCase()).toBe(specialist.address.toLowerCase());
    expect(subHop.authority).toBe(hashDelegation(mgrToSpec));
    expect(subHop.signature.length).toBeGreaterThan(2);
    const redeemerCaveat = subHop.caveats.find(
      (c) =>
        c.enforcer.toLowerCase() ===
        env.caveatEnforcers.RedeemerEnforcer!.toLowerCase(),
    );
    expect(redeemerCaveat).toBeDefined();
    expect(redeemerCaveat!.terms.toLowerCase()).toContain(
      FACILITATOR.slice(2).toLowerCase(),
    );

    // The Manager→specialist edge chains onto the EOA→Manager 7715 root
    // (authority = hash(root)) — it is NOT a fresh ROOT_AUTHORITY grant.
    expect(mgrToSpec.delegator.toLowerCase()).toBe(manager.address.toLowerCase());
    expect(mgrToSpec.delegate.toLowerCase()).toBe(specialist.address.toLowerCase());
    expect(mgrToSpec.authority).toBe(hashDelegation(rootLink));

    // The root link is the ingested EOA → Manager grant (the chain's only root).
    expect(rootLink.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());
    expect(rootLink.delegate.toLowerCase()).toBe(manager.address.toLowerCase());

    // The delegator whose USDC moves is the user's EOA (root), not the Manager.
    expect(redemption.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());
    expect(redemption.delegationManager).toBe(env.DelegationManager);
  });

  it("throws for a buyer that was never delegated to (nothing to redeem)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const adapter = new RealDelegationAdapter(keystore, config);

    await expect(
      adapter.buildRedemption({
        buyerAddress: "0x9999999999999999999999999999999999999999",
        amount: 1n,
        asset: USDC,
        payTo: PAYTO,
        network: NETWORK,
      }),
    ).rejects.toThrow(/no delegation held/i);
  });

  it("chains a Manager→facilitator sub-hop onto the ingested ERC-7715 root grant (single-hop)", async () => {
    const keystore = new AgentKeystore(upgradedClient(), "deleg-seed");
    const manager = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);
    const { wire, rootAddress } = rootGrantWire({ managerAddress: manager.address });

    adapter.ingestSignedRootDelegation(wire);
    const redemption = await adapter.buildRedemption({
      buyerAddress: manager.address,
      amount: 500_000n,
      asset: USDC,
      payTo: PAYTO,
      network: NETWORK,
      facilitatorAddresses: [FACILITATOR],
    });

    // The redemption is a 2-hop chain: a fresh Manager→facilitator sub-hop chained
    // onto the browser's root grant. This is the session-4 fix — the x402
    // facilitator (not the Manager) must be the leaf redeemer of the on-chain
    // redeemDelegations, so we can't hand the 7715 context over verbatim.
    const chain = decodeDelegations(redemption.permissionContext);
    expect(chain).toHaveLength(2);
    const [subHop, rootLink] = chain as [
      (typeof chain)[number],
      (typeof chain)[number],
    ];

    // The root link is the ingested EOA → Manager grant (untouched).
    expect(rootLink.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());
    expect(rootLink.delegate.toLowerCase()).toBe(manager.address.toLowerCase());

    // The sub-hop is signed BY the Manager and chains onto the root grant
    // (authority = hash(parent)) — a genuine subset of the Manager's authority.
    expect(subHop.delegator.toLowerCase()).toBe(manager.address.toLowerCase());
    expect(subHop.authority).toBe(hashDelegation(rootLink));
    expect(subHop.signature.length).toBeGreaterThan(2); // really signed, not "0x"

    // The sub-hop constrains its redeemer to the facilitator (a RedeemerEnforcer
    // caveat) — so only the facilitator can present this chain on-chain.
    const env = getSmartAccountsEnvironment(baseSepolia.id);
    const redeemerCaveat = subHop.caveats.find(
      (c) =>
        c.enforcer.toLowerCase() ===
        env.caveatEnforcers.RedeemerEnforcer!.toLowerCase(),
    );
    expect(redeemerCaveat).toBeDefined();
    expect(redeemerCaveat!.terms.toLowerCase()).toContain(
      FACILITATOR.slice(2).toLowerCase(),
    );

    // The delegator whose USDC moves is the user's EOA (root of the chain); the
    // DelegationManager is the canonical one the facilitator settles against.
    expect(redemption.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());
    expect(redemption.delegationManager).toBe(env.DelegationManager);
  });

  it("upgrades the Manager's EOA on-chain (EIP-7702) before building the sub-hop", async () => {
    const sponsor = new FakeSponsor();
    const keystore = new AgentKeystore(upgradedClient(), "deleg-seed", sponsor);
    const manager = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);
    const { wire } = rootGrantWire({ managerAddress: manager.address });

    adapter.ingestSignedRootDelegation(wire);
    await adapter.buildRedemption({
      buyerAddress: manager.address,
      amount: 500_000n,
      asset: USDC,
      payTo: PAYTO,
      network: NETWORK,
      facilitatorAddresses: [FACILITATOR],
    });

    // The Manager signs the sub-hop, so it must carry 7702 code at settle for the
    // DelegationManager's ERC-1271 check — buildRedemption ensures that upgrade.
    expect(sponsor.upgraded.map((a) => a.toLowerCase())).toEqual([
      manager.address.toLowerCase(),
    ]);
  });

  it("multi-hop: builds one continuous chain to the EOA and upgrades EVERY intermediate agent EOA", async () => {
    const sponsor = new FakeSponsor();
    const keystore = new AgentKeystore(upgradedClient(), "deleg-seed", sponsor);
    const manager = await keystore.create();
    const specialist = await keystore.create();
    const sub = await keystore.create();
    const adapter = new RealDelegationAdapter(keystore, config);

    // root EOA → Manager (ERC-7715, decoded + seeded at ingest) → specialist →
    // sub. Every server-signed edge chains onto its delegator's inbound grant, so
    // authority is one continuous path back to the user's EOA (step 5) — no longer
    // a chain that dead-ends at the Manager.
    const { wire, rootAddress } = rootGrantWire({ managerAddress: manager.address });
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
      payTo: PAYTO,
      network: NETWORK,
      facilitatorAddresses: [FACILITATOR],
    });

    // 4-hop chain (leaf → root): sub→facilitator sub-hop, specialist→sub,
    // manager→specialist, EOA→manager.
    const chain = decodeDelegations(redemption.permissionContext);
    expect(chain).toHaveLength(4);
    const [subHop, specToSub, mgrToSpec, rootLink] = chain as [
      (typeof chain)[number],
      (typeof chain)[number],
      (typeof chain)[number],
      (typeof chain)[number],
    ];
    expect(subHop.delegator.toLowerCase()).toBe(sub.address.toLowerCase());
    expect(specToSub.delegator.toLowerCase()).toBe(specialist.address.toLowerCase());
    expect(mgrToSpec.delegator.toLowerCase()).toBe(manager.address.toLowerCase());
    expect(rootLink.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());

    // Each link chains to its parent (authority = hash(parent)); only the EOA →
    // Manager 7715 root is a ROOT_AUTHORITY grant.
    expect(subHop.authority).toBe(hashDelegation(specToSub));
    expect(specToSub.authority).toBe(hashDelegation(mgrToSpec));
    expect(mgrToSpec.authority).toBe(hashDelegation(rootLink));
    expect(rootLink.authority).toBe(ROOT_AUTHORITY);

    // The redemption roots at the user's EOA whose USDC moves (not the Manager).
    expect(redemption.delegator.toLowerCase()).toBe(rootAddress.toLowerCase());

    // EVERY keystore-controlled signer whose hop the DelegationManager ERC-1271-
    // validates at settle was upgraded on-chain first: the buyer (signs the
    // sub-hop) + each intermediate delegator (Manager, specialist). The user's EOA
    // root is upgraded by MetaMask via the 7715 grant, so it is NOT in the set.
    const upgraded = sponsor.upgraded.map((a) => a.toLowerCase());
    expect([...upgraded].sort()).toEqual(
      [sub.address, specialist.address, manager.address]
        .map((a) => a.toLowerCase())
        .sort(),
    );
    expect(upgraded).not.toContain(rootAddress.toLowerCase());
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
        payTo: PAYTO,
        network: NETWORK,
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

/** A DelegationManager address the browser's ERC-7715 grant reports (fake). */
const ROOT_DELEGATION_MANAGER =
  "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as Hex;

/**
 * Build a browser-granted root → manager ERC-7715 permission wire. The real
 * `PermissionResponse.context` is an ABI-encoded delegation array (root EOA →
 * Manager) — the same blob the facilitator redeems — so the fixture builds a
 * genuine encoded delegation. The adapter feeds it to
 * `createx402DelegationProvider`, which *decodes* it to chain a Manager→facilitator
 * sub-hop onto it. The `delegator` is the user's EOA (the 7702 account the adapter
 * under test does NOT control — exactly like the real MetaMask account).
 */
function rootGrantWire(opts: {
  managerAddress: Hex;
  delegator?: Hex;
}): { wire: RootGrantWire; rootAddress: Hex } {
  const rootAddress = (opts.delegator ?? PAYTO) as Hex;
  // A real root → Manager delegation, ABI-encoded as the 7715 permission context.
  const parent = createDelegation({
    environment: getSmartAccountsEnvironment(baseSepolia.id),
    from: rootAddress, // the user's EOA (the 7702 delegator whose USDC moves)
    to: opts.managerAddress, // the Manager (the 7715 grantee)
    scope: { type: "erc20TransferAmount", tokenAddress: USDC, maxAmount: 50_000_000n },
  });
  const permissionsContext = encodeDelegations([parent]);
  const wire: RootGrantWire = {
    delegate: opts.managerAddress,
    delegator: rootAddress,
    permissionsContext,
    delegationManager: ROOT_DELEGATION_MANAGER,
    accountMetadata: [{ factory: "0x000000000000000000000000000000000000fac7", factoryData: "0xdeadbeef" }],
  };
  return { wire, rootAddress };
}

describe("RealDelegationAdapter — Option A (browser-granted ERC-7715 root permission)", () => {
  it("delegate() on an ingested edge returns the REAL granted permission (not mocked)", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { wire, rootAddress } = rootGrantWire({
      managerAddress: manager.address,
    });
    const adapter = new RealDelegationAdapter(keystore, config);

    const { delegationRef } = adapter.ingestSignedRootDelegation(wire);
    expect(delegationRef).toBe(keccak256(wire.permissionsContext as Hex));

    // The engine still calls delegate() for the root → Manager edge; with the
    // ingested ERC-7715 permission it resolves to the REAL grant, not the mock.
    const receipt = await adapter.delegate({
      missionId: "m1",
      fromAddress: rootAddress, // the user's EOA the keystore does NOT control
      toAddress: manager.address,
      budgetCap: "50000000",
      caveats: [],
    });

    expect(receipt.delegationRef).toBe(delegationRef);
    expect(receipt.tx).toMatchObject({ kind: "delegation", hash: null, mocked: false });
  });

  it("revoke() tears down an ingested ERC-7715 root permission off-chain", async () => {
    const keystore = new AgentKeystore(client, "deleg-seed");
    const manager = await keystore.create();
    const { wire } = rootGrantWire({ managerAddress: manager.address });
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
        payTo: PAYTO,
        network: NETWORK,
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
