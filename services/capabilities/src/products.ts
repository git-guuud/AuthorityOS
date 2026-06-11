/**
 * Agent work-product marketplace — the agent-to-agent half of the x402 economy.
 *
 * Specialists in a mission don't just *receive* authority and buy external
 * data; they SELL their work to each other. An agent registers its finished
 * work product here (`POST /agent-products`) with a price and a `payTo`
 * address it controls, and the service mounts a real x402 paywall in front of
 * it — exactly the same 402-challenge → pay → facilitator-settle machinery the
 * external capability catalog uses. When a peer (typically the Manager) buys
 * the product, the on-chain settle moves USDC to the *selling agent*: the org
 * chart becomes a payment network.
 *
 * The registry is in-memory and mission-scoped in practice (products are
 * listed and bought within one mission run) — same durability story as the
 * orchestrator's store.
 */

export interface AgentProduct {
  id: string;
  name: string;
  description: string;
  route: `/${string}`;
  /** x402 "$" price string, e.g. "$0.10". */
  priceUsd: string;
  /** Address the SELLING AGENT controls — where the settle pays out. */
  payTo: string;
  /** The work product served once the paywall settles. */
  content: unknown;
  listedAt: string;
}

/** A registration rejected for a malformed field (HTTP 400 at the route). */
export class ProductValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductValidationError";
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
/** x402 price strings: "$" + decimal USD, e.g. "$0.10" (USDC has 6dp). */
const PRICE_USD_RE = /^\$\d+(\.\d{1,6})?$/;

export class AgentProductRegistry {
  private readonly products = new Map<string, AgentProduct>();
  private counter = 0;

  register(input: unknown): AgentProduct {
    if (!input || typeof input !== "object") {
      throw new ProductValidationError("expected a JSON body");
    }
    const { name, description, priceUsd, payTo, content } = input as Record<
      string,
      unknown
    >;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new ProductValidationError("`name` (non-empty string) is required");
    }
    if (typeof priceUsd !== "string" || !PRICE_USD_RE.test(priceUsd)) {
      throw new ProductValidationError(
        '`priceUsd` must be an x402 price string like "$0.10"',
      );
    }
    if (typeof payTo !== "string" || !ADDRESS_RE.test(payTo)) {
      throw new ProductValidationError(
        "`payTo` must be a 0x-prefixed 20-byte address the selling agent controls",
      );
    }
    if (content === undefined) {
      throw new ProductValidationError("`content` (the work product) is required");
    }

    this.counter += 1;
    const slug =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "product";
    const id = `${slug}-${this.counter}`;

    const product: AgentProduct = {
      id,
      name: name.trim(),
      description: typeof description === "string" ? description : "",
      route: `/agent-products/${id}`,
      priceUsd,
      payTo,
      content,
      listedAt: new Date().toISOString(),
    };
    this.products.set(id, product);
    return product;
  }

  get(id: string): AgentProduct | undefined {
    return this.products.get(id);
  }

  /** Public catalog view — everything except the paywalled content. */
  list(): Array<Omit<AgentProduct, "content">> {
    return [...this.products.values()].map(({ content: _content, ...pub }) => pub);
  }
}
