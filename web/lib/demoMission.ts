/**
 * Canonical demo mission — the curated goal + budget that reliably renders the
 * full authority lifecycle described in design.md:
 *
 *   root (Smart Account)
 *     → Manager designs the institution
 *     → Research Agent + Writer Agent (scoped ERC-7710 delegations)
 *     → Research buys live CoinGecko data through the x402 proxy, then redelegates
 *       a subset of its authority to a Trend Specialist
 *     → dissolve (revoke newest-first), budget reclaimed
 *
 * Single source of truth for the launch form's defaults and the one-click
 * "Run sample mission" button, so every demo run starts from identical inputs.
 */
export const DEMO_MISSION = {
  goal: "Research the 2026 NFT gaming market and draft a launch brief.",
  /** Budget in human USDC units; the panel converts to 6dp smallest-unit. */
  budgetUsdc: "50",
} as const;
