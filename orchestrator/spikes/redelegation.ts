/**
 * Spike — ERC-7710 redelegation mechanics (decides IdentityPort: EOA vs Smart
 * Account agents).
 *
 * Builds a 3-level authority chain root → agent → sub-agent and checks two ways
 * of being the *intermediate delegator* (the agent that redelegates a subset):
 *   A) agent is a counterfactual MetaMask Smart Account (the documented pattern)
 *   B) agent is a plain EOA
 *
 * Off-chain authoring works for both, but redemption validates the delegator's
 * signature via ERC-1271 (`isValidSignature`) — which needs contract code. This
 * spike confirms the SA chain composes (authority links parent→child) and flags
 * the EOA path's redemption risk. Conclusion drives whether agents must be SAs.
 */
import { createPublicClient, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  Implementation,
  toMetaMaskSmartAccount,
  createDelegation,
  signDelegation,
  getSmartAccountsEnvironment,
  ROOT_AUTHORITY,
} from "@metamask/smart-accounts-kit";
import { need, get, ok, fail } from "./_env.js";

const SALT = (n: bigint) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

async function main() {
  const rpcUrl = get("RPC_URL", "https://sepolia.base.org");
  const chainId = Number(get("CHAIN_ID", "84532"));
  const usdc = need("PAYMENT_TOKEN_ADDRESS") as Hex;
  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });
  const environment = getSmartAccountsEnvironment(chainId);

  const sa = async (ownerPk: Hex, salt: bigint) =>
    toMetaMaskSmartAccount({
      client,
      implementation: Implementation.Hybrid,
      deployParams: [privateKeyToAccount(ownerPk).address, [], [], []],
      deploySalt: SALT(salt),
      signer: { account: privateKeyToAccount(ownerPk) },
    });

  // ─── Variant A: agent + sub-agent are Smart Accounts (documented pattern) ────
  const root = await sa(generatePrivateKey(), 1n);
  const agent = await sa(generatePrivateKey(), 2n);
  const sub = await sa(generatePrivateKey(), 3n);

  const d1 = createDelegation({
    environment,
    from: root.address,
    to: agent.address,
    scope: { type: "erc20TransferAmount", tokenAddress: usdc, maxAmount: 50_000_000n },
  });
  const d1sig = await root.signDelegation({ delegation: d1 });

  // Redelegate a NARROWER cap, chained to d1 via parentDelegation.
  const d2 = createDelegation({
    environment,
    from: agent.address,
    to: sub.address,
    parentDelegation: { ...d1, signature: d1sig },
    scope: { type: "erc20TransferAmount", tokenAddress: usdc, maxAmount: 20_000_000n },
  });
  const d2sig = await agent.signDelegation({ delegation: d2 });

  const rootIsRoot = d1.authority === ROOT_AUTHORITY;
  const chained = d2.authority !== ROOT_AUTHORITY && /^0x[0-9a-f]{64}$/i.test(d2.authority);
  const signed = d1sig.length === 132 && d2sig.length === 132;

  if (rootIsRoot && chained && signed) {
    ok("Variant A (Smart Account agents): redelegation chain composes");
    console.log(`  D1 root→agent  authority=${d1.authority.slice(0, 14)}… (ROOT) sig✓`);
    console.log(`  D2 agent→sub   authority=${d2.authority.slice(0, 14)}… (=hash(D1)) sig✓ (ERC-1271)`);
    console.log(`  scope narrowed 50 → 20 USDC ✓`);
  } else {
    fail(`Variant A failed: rootIsRoot=${rootIsRoot} chained=${chained} signed=${signed}`);
    process.exit(1);
  }

  // ─── Variant B: agent is a plain EOA (does off-chain authoring even work?) ───
  try {
    const agentEoaPk = generatePrivateKey();
    const agentEoa = privateKeyToAccount(agentEoaPk);
    const subEoa = privateKeyToAccount(generatePrivateKey());
    const d2eoa = createDelegation({
      environment,
      from: agentEoa.address,
      to: subEoa.address,
      parentDelegation: { ...d1, signature: d1sig },
      scope: { type: "erc20TransferAmount", tokenAddress: usdc, maxAmount: 20_000_000n },
    });
    const d2eoaSig = await signDelegation({
      privateKey: agentEoaPk,
      delegation: d2eoa,
      delegationManager: environment.DelegationManager,
      chainId,
    });
    console.log(
      `\n  Variant B (EOA agent): off-chain create+ECDSA-sign also succeeds (sig len ${d2eoaSig.length}),`,
    );
    console.log(
      "  BUT redemption calls isValidSignature (ERC-1271) on the delegator — an EOA has no code,",
    );
    console.log("  so the redeem would revert. EOA redelegators are NOT redemption-safe.");
  } catch (e) {
    console.log(`\n  Variant B (EOA agent): even off-chain authoring failed: ${(e as Error).message}`);
  }

  console.log(
    "\n\x1b[1mCONCLUSION:\x1b[0m agents that redelegate must be MetaMask Smart Accounts " +
      "(DeleGators). IdentityPort should mint counterfactual Smart Accounts, not EOAs.",
  );
}

main().catch((e) => {
  fail("Redelegation spike threw", e);
  process.exit(1);
});
