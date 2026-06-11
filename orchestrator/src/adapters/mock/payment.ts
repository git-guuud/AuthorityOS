/**
 * MOCK PaymentPort — fakes the x402 marketplace. Purchases return the requested
 * price (≤ maxPrice), canned data, and a `mocked: true` payment tx; work-product
 * listings are held in-memory and their content is served back when a peer
 * "buys" the listed endpoint, so the agent-to-agent economy round-trips its real
 * payloads even fund-free. The real adapter performs the x402 402-handshake and
 * settles on-chain.
 */

import type {
  ListWorkProductParams,
  PaymentPort,
  PurchaseParams,
  PurchaseReceipt,
  WorkProductListing,
} from "../../ports/index.js";
import { mockTxReceipt } from "./util.js";

export class MockPaymentAdapter implements PaymentPort {
  /** Listed work products by their fake endpoint (content served on purchase). */
  private readonly listings = new Map<string, ListWorkProductParams>();
  private listingCounter = 0;

  async purchaseCapability({
    name,
    endpoint,
    maxPrice,
  }: PurchaseParams): Promise<PurchaseReceipt> {
    // An inter-agent purchase: serve the seller's actual listed work product.
    const listing = this.listings.get(endpoint);
    return {
      price: maxPrice, // mock pays exactly the ceiling
      tx: mockTxReceipt("x402-payment"),
      data: listing
        ? listing.content
        : {
            mocked: true,
            capability: name,
            endpoint,
            note: "[MOCK] canned capability payload — the real adapter buys live data via x402.",
          },
    };
  }

  async listWorkProduct(
    params: ListWorkProductParams,
  ): Promise<WorkProductListing> {
    this.listingCounter += 1;
    const endpoint = `mock://agent-products/${params.missionId}/${this.listingCounter}`;
    this.listings.set(endpoint, params);
    return { endpoint, price: params.price };
  }
}
