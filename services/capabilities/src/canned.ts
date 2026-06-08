/**
 * The capability catalog this service sells behind x402 paywalls. The *authority
 * mechanics* (x402 402-challenge → pay → settle) are real; the capability
 * *work product* (the data each endpoint returns) is canned-but-plausible, which
 * design.md explicitly allows ("Mock/stub the agent work product freely").
 *
 * `route` is the paywalled path; `priceUsd` is the x402 `$`-denominated price
 * (settled in Base Sepolia USDC). The Research Agent's mocked plan already names
 * "Premium Trend Data Feed" — kept identical here so the real seller slots into
 * the same narrative when the buyer-side PaymentPort lands (Day 5).
 */

export interface Capability {
  id: string;
  name: string;
  route: `/${string}`;
  priceUsd: string; // x402 "$" price string, e.g. "$0.50"
  description: string;
  /** Canned-but-plausible payload returned once payment settles. */
  data: unknown;
}

export const CAPABILITIES: Capability[] = [
  {
    id: "trend-data",
    name: "Premium Trend Data Feed",
    route: "/capabilities/trend-data",
    priceUsd: "$0.50",
    description: "2026 NFT gaming market trend signals (premium feed).",
    data: {
      capability: "Premium Trend Data Feed",
      generatedAt: "2026-06-08T00:00:00.000Z",
      market: "NFT gaming",
      year: 2026,
      signals: [
        { trend: "On-chain achievement assets", momentum: 0.82, confidence: "high" },
        { trend: "Interoperable item standards (ERC-6551 bound)", momentum: 0.74, confidence: "high" },
        { trend: "AI-generated procedural NFT worlds", momentum: 0.69, confidence: "medium" },
        { trend: "Gasless onboarding via Smart Accounts", momentum: 0.66, confidence: "medium" },
      ],
      note: "[CANNED DATA] real x402 settlement, stubbed work product.",
    },
  },
  {
    id: "analytics",
    name: "Market Analytics",
    route: "/capabilities/analytics",
    priceUsd: "$0.25",
    description: "Aggregate market-size & growth analytics for the segment.",
    data: {
      capability: "Market Analytics",
      generatedAt: "2026-06-08T00:00:00.000Z",
      tam2026Usd: 14_200_000_000,
      yoyGrowth: 0.41,
      topChainsByVolume: ["Base", "Arbitrum", "Ronin"],
      note: "[CANNED DATA] real x402 settlement, stubbed work product.",
    },
  },
];
