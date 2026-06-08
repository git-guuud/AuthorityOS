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
  /** Display name of the capability, e.g. "Premium Trend Data Feed". */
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

export interface PaymentPort {
  purchaseCapability(params: PurchaseParams): Promise<PurchaseReceipt>;
}
