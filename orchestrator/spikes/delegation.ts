/**
 * Spike 2 — MetaMask Delegation Toolkit: create + sign one ERC-7710 delegation
 * from a Smart Account to a throwaway delegate key, scoped with a USDC budget
 * cap (the same caveat shape our DelegationPort will encode).
 *
 * Counterfactual only: derives the Smart Account address and produces a valid
 * ERC-1271 delegation signature. No on-chain deploy, no funds required — this
 * proves the toolkit + viem compose on Base Sepolia. The redeem tx is settled by
 * the x402 facilitator at payment time (Day 5).
 */
import { createPublicClient, http, type Hex } from "viem";
import { baseSepolia } from "viem/chains";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import {
  Implementation,
  toMetaMaskSmartAccount,
  createDelegation,
  getSmartAccountsEnvironment,
} from "@metamask/smart-accounts-kit";
import { need, get, ok, fail } from "./_env.js";

async function main() {
  const rpcUrl = get("RPC_URL", "https://sepolia.base.org");
  const chainId = Number(get("CHAIN_ID", "84532"));
  const usdc = need("PAYMENT_TOKEN_ADDRESS") as Hex;

  const client = createPublicClient({ chain: baseSepolia, transport: http(rpcUrl) });

  // Throwaway keys — owner of the Smart Account, and the delegate it grants to.
  const owner = privateKeyToAccount(generatePrivateKey());
  const delegate = privateKeyToAccount(generatePrivateKey());

  const environment = getSmartAccountsEnvironment(chainId);
  ok(`DeleGator environment for chain ${chainId}: DelegationManager=${environment.DelegationManager}`);

  // Counterfactual Hybrid Smart Account owned by the throwaway EOA.
  const smartAccount = await toMetaMaskSmartAccount({
    client,
    implementation: Implementation.Hybrid,
    deployParams: [owner.address, [], [], []],
    deploySalt: "0x0000000000000000000000000000000000000000000000000000000000000001",
    signer: { account: owner },
  });
  ok(`Smart Account (counterfactual) address: ${smartAccount.address}`);

  // Budget-capped ERC-7710 delegation: at most 50 USDC may move via this grant.
  const delegation = createDelegation({
    environment,
    from: smartAccount.address,
    to: delegate.address,
    scope: { type: "erc20TransferAmount", tokenAddress: usdc, maxAmount: 50_000_000n },
  });
  ok(
    `Created ERC-7710 delegation ${smartAccount.address} → ${delegate.address} ` +
      `with ${delegation.caveats.length} caveat(s) (USDC budget cap)`,
  );

  // Sign it as the Smart Account (EIP-712 / ERC-1271).
  const signature = await smartAccount.signDelegation({ delegation });
  if (!signature || !signature.startsWith("0x") || signature.length < 10) {
    fail("signDelegation returned an empty/invalid signature", signature);
    process.exit(1);
  }
  ok(`Signed delegation (ERC-1271): ${signature.slice(0, 26)}… (${signature.length} chars)`);

  console.log(
    JSON.stringify(
      {
        delegate: delegation.delegate,
        delegator: delegation.delegator,
        authority: delegation.authority,
        caveats: delegation.caveats,
        salt: delegation.salt,
      },
      (_k, v) => (typeof v === "bigint" ? v.toString() : v),
      2,
    ),
  );
}

main().catch((e) => {
  fail("Delegation spike threw", e);
  process.exit(1);
});
