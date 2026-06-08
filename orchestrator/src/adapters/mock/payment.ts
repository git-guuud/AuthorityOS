/**
 * MOCK PaymentPort — fakes an x402 capability purchase. Returns the requested
 * price (≤ maxPrice), canned data, and a `mocked: true` payment tx. The real
 * adapter (Day 5) performs the x402 402-handshake and settles on-chain.
 */

import type {
  PaymentPort,
  PurchaseParams,
  PurchaseReceipt,
} from "../../ports/index.js";
import { mockTxReceipt } from "./util.js";

export class MockPaymentAdapter implements PaymentPort {
  async purchaseCapability({
    name,
    endpoint,
    maxPrice,
  }: PurchaseParams): Promise<PurchaseReceipt> {
    return {
      price: maxPrice, // mock pays exactly the ceiling
      tx: mockTxReceipt("x402-payment"),
      data: {
        mocked: true,
        capability: name,
        endpoint,
        note: "[MOCK] canned capability payload — replaced by real x402 on Day 5.",
      },
    };
  }
}
