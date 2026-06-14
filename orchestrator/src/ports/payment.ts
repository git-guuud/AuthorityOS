/**
 * PaymentPort — x402 capability acquisition.
 *
 * An agent that hits a capability gap pays an HTTP 402 paywalled service from
 * within its delegated budget and receives the capability. The real adapter
 * (Day 5) performs the x402 handshake and settles on-chain; the mock returns a
 * canned-but-plausible payload and a `mocked: true` payment tx.
 */

import type { Address, TokenAmount } from "@authorityos/shared";
import type { TxReceipt } from "./types.js";

export interface PurchaseParams {
  missionId: string;
  /** On-chain identity of the buying agent (spend drawn from its budget). */
  buyerAddress: Address;
  /** Display name of the capability, e.g. "Venice web search — market landscape". */
  name: string;
  /** The x402-paywalled endpoint. */
  endpoint: string;
  /** Ceiling the agent is willing to pay. */
  maxPrice: TokenAmount;
}

export interface PurchaseReceipt {
  /** Actual price paid (≤ maxPrice). */
  price: TokenAmount;
  /** The relayed x402 payment transaction. */
  tx: TxReceipt;
  /** The capability payload returned by the service (mocked content is fine). */
  data: unknown;
}

/** A work product an agent lists FOR SALE on the x402 marketplace. */
export interface ListWorkProductParams {
  missionId: string;
  /** Address the SELLING agent controls — the x402 settle pays out here. */
  sellerAddress: Address;
  /** Display name, e.g. "Trend Specialist — findings". */
  name: string;
  description: string;
  /** Listing price in atomic token units (USDC 6dp). */
  price: TokenAmount;
  /** The work product served to the buyer once the paywall settles. */
  content: unknown;
}

export interface WorkProductListing {
  /** The now-paywalled x402 endpoint a peer agent can purchase. */
  endpoint: string;
  price: TokenAmount;
}

export interface PaymentPort {
  purchaseCapability(params: PurchaseParams): Promise<PurchaseReceipt>;
  /**
   * List an agent's work product for sale behind a real x402 paywall, priced
   * with a `payTo` the selling agent controls — the agent-to-agent half of the
   * economy. A peer then buys it via the normal {@link purchaseCapability}
   * path, so the settle moves USDC between agents along the org chart.
   */
  listWorkProduct(params: ListWorkProductParams): Promise<WorkProductListing>;
}
