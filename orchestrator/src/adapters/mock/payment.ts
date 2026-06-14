/**
 * MOCK PaymentPort — fakes the x402 marketplace. Purchases return the requested
 * price (≤ maxPrice), canned data, and a `mocked: true` payment tx; work-product
 * listings are held in-memory and their content is served back when a peer
 * "buys" the listed endpoint, so the agent-to-agent economy round-trips its real
 * payloads even fund-free. The real adapter performs the x402 402-handshake and
 * settles on-chain.
 *
 * For an external (non-listing) buy the canned payload mirrors the REAL Venice
 * gateway's envelope shape ({@link mockVeniceEnvelope}), keyed off the gateway
 * route in the endpoint (`/venice/<kind>`): a web-search answer with citations, a
 * reasoned answer, or an image data URL. That keeps the fund-free demo realistic
 * (downstream discovery, report synthesis, and image rendering all see Venice-
 * shaped data) and clearly marked `mocked: true`.
 */

import type {
  ListWorkProductParams,
  PaymentPort,
  PurchaseParams,
  PurchaseReceipt,
  WorkProductListing,
} from "../../ports/index.js";
import { mockTxReceipt } from "./util.js";

/** A 1×1 transparent PNG — a valid, tiny image data URL the UI can render. */
const MOCK_IMAGE_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Parse the gateway capability kind from a `/venice/<kind>` endpoint. */
function kindFromEndpoint(endpoint: string): "web-search" | "reasoning" | "image" {
  const m = endpoint.match(/\/venice\/(web-search|reasoning|image)\b/);
  return (m?.[1] as "web-search" | "reasoning" | "image") ?? "reasoning";
}

/** Best-effort prompt extraction from the endpoint's `?prompt=` query (for realism). */
function promptFromEndpoint(endpoint: string): string {
  const m = endpoint.match(/[?&]prompt=([^&]*)/);
  if (!m) return "the agent's objective";
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return m[1]!;
  }
}

/**
 * Canned payload mirroring the real Venice gateway envelope (services/capabilities
 * `VeniceResult`), so the fund-free path produces Venice-shaped data. Honest:
 * `mocked: true`, no real inference happens.
 */
function mockVeniceEnvelope(name: string, endpoint: string): Record<string, unknown> {
  const kind = kindFromEndpoint(endpoint);
  const prompt = promptFromEndpoint(endpoint);
  const base = {
    provider: "Venice" as const,
    capability: `venice-${kind}`,
    kind,
    model: "[MOCK] venice-model",
    prompt,
    name,
    mocked: true as const,
    note: "[MOCK] canned Venice payload — the real gateway runs live inference behind x402.",
  };
  if (kind === "image") {
    return {
      ...base,
      data: {
        imageDataUrl: MOCK_IMAGE_DATA_URL,
        format: "png",
        imageModel: "[MOCK] venice-image",
      },
    };
  }
  if (kind === "web-search") {
    return {
      ...base,
      // Two citations → the engine's countDiscoveries spawns 2 sub-agents.
      data: {
        answer: `[MOCK] Web-searched answer for: ${prompt}`,
        citations: [
          { title: "[MOCK] Source A", url: "https://example.com/a" },
          { title: "[MOCK] Source B", url: "https://example.com/b" },
        ],
      },
    };
  }
  return { ...base, data: { answer: `[MOCK] Reasoned answer for: ${prompt}` } };
}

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
      data: listing ? listing.content : mockVeniceEnvelope(name, endpoint),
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
