/**
 * Spike 4a — x402 facilitator reachability + scheme/network support.
 * Confirms the configured facilitator is live and supports settling our
 * payment token's network (Base Sepolia, 84532). The full buyer "pay a 402"
 * flow needs a paywalled seller endpoint — we stand that up in Day 5.
 */
import { get, ok, fail } from "./_env.js";

async function main() {
  const facilitator = get("X402_FACILITATOR_URL", "https://x402.org/facilitator");
  const token = get("PAYMENT_TOKEN_ADDRESS");
  const chainId = get("CHAIN_ID", "84532");

  const res = await fetch(`${facilitator}/supported`);
  const text = await res.text();
  if (!res.ok) {
    fail(`x402 facilitator /supported HTTP ${res.status}`, text.slice(0, 600));
    process.exit(1);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    fail("x402 /supported did not return JSON", text.slice(0, 600));
    process.exit(1);
  }

  ok(`x402 facilitator reachable: ${facilitator}/supported`);
  const kinds = (json as { kinds?: unknown }).kinds ?? json;
  console.log(JSON.stringify(kinds, null, 2).slice(0, 1500));

  const blob = JSON.stringify(json).toLowerCase();
  const hasBaseSepolia =
    blob.includes("base-sepolia") || blob.includes(`"${chainId}"`) || blob.includes(`:${chainId}`);
  if (hasBaseSepolia) {
    ok(`x402 facilitator advertises Base Sepolia (${chainId}) support`);
  } else {
    console.log(
      `(note) Base Sepolia not obviously listed in /supported; verify network naming in Day 5. token=${token}`,
    );
  }
}

main().catch((e) => {
  fail("x402 spike threw", e);
  process.exit(1);
});
