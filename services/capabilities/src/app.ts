import cors from "cors";
import express, { type Express, type Request } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { x402ExactEvmErc7710ServerScheme } from "@metamask/x402";
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
  type RoutesConfig,
} from "@x402/core/server";
import {
  GATEWAY_BASE,
  VeniceConfigError,
  VeniceGateway,
  VenicePromptError,
  VeniceUpstreamError,
  VENICE_CAPABILITIES,
  type ImageOptions,
  type VeniceGatewayOptions,
} from "./venice.js";
import { AgentProductRegistry, ProductValidationError } from "./products.js";

/** CAIP-2 network id, e.g. `eip155:84532`. */
type Network = `${string}:${string}`;

export interface CapabilityServerConfig {
  /** Seller address payments settle to (the demo's revenue wallet). */
  payTo: string;
  /** x402 facilitator base URL (verifies + settles payments). */
  facilitatorUrl: string;
  /** CAIP-2 network id; Base Sepolia = "eip155:84532". */
  network: string;
  /**
   * Sync supported schemes/assets with the facilitator on startup. Defaults to
   * true (the resource server must learn the facilitator's supported kinds
   * before it can build a 402 challenge). Tests inject a stub `facilitatorClient`
   * so this stays offline.
   */
  syncFacilitatorOnStart?: boolean;
  /**
   * Override the facilitator client — tests pass a stub whose `getSupported()`
   * returns the kinds, so the 402-challenge path needs no network. Production
   * leaves this undefined → a real {@link HTTPFacilitatorClient}.
   */
  facilitatorClient?: FacilitatorClient;
  /**
   * Pre-built Venice gateway — lets tests inject a fake fetch and the boot script
   * tune models/timeout/key. Defaults to a real gateway from {@link gatewayOptions}.
   */
  gateway?: VeniceGateway;
  /** Options for the default gateway when `gateway` isn't given. */
  gatewayOptions?: VeniceGatewayOptions;
}

/** Parse per-call image overrides from the query string (bounded to Venice's limits). */
function readImageOptions(query: Request["query"]): ImageOptions {
  const dim = (v: unknown): number | undefined => {
    if (typeof v !== "string") return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1280) : undefined;
  };
  const fmt = query.format;
  return {
    width: dim(query.width),
    height: dim(query.height),
    format: fmt === "png" || fmt === "jpeg" || fmt === "webp" ? fmt : undefined,
  };
}

/** Read the buyer's prompt from the query string (`prompt` or `q`). */
function readPrompt(query: Request["query"]): string {
  if (typeof query.prompt === "string") return query.prompt;
  if (typeof query.q === "string") return query.q;
  return "";
}

/**
 * The x402 Venice-gateway seller. Each of the three Venice capabilities
 * (`web-search`, `reasoning`, `image`) is a paywalled `GET ${GATEWAY_BASE}/<kind>`
 * route: a real x402 paywall (402 challenge → client pays → facilitator verifies
 * + settles → resource is served). The buyer passes its prompt in the query
 * string (`?prompt=…`); the handler calls Venice once and returns the output. An
 * unpaywalled `GET ${GATEWAY_BASE}` (and `/capabilities`) lets a buyer discover
 * the menu + per-call prices before paying.
 *
 * **Option A — delegated payment (the AuthorityOS thesis).** Each route is priced
 * with `assetTransferMethod: "erc7710"`, scheme {@link x402ExactEvmErc7710ServerScheme}.
 * A buyer pays by *redeeming an ERC-7710 delegation* — USDC moves from the root
 * MetaMask Smart Account, bounded on-chain by the delegated budget cap. Needs a
 * facilitator advertising erc7710 support (MetaMask's), not the plain x402.org one.
 */
export function createCapabilityApp(config: CapabilityServerConfig): Express {
  const { payTo, facilitatorUrl, syncFacilitatorOnStart = true } = config;
  const network = config.network as Network;
  const gateway = config.gateway ?? new VeniceGateway(config.gatewayOptions);

  const facilitator =
    config.facilitatorClient ?? new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(
    network,
    new x402ExactEvmErc7710ServerScheme(),
  );

  // One paywalled route per Venice capability, each priced in USD (settled in
  // USDC via an ERC-7710 delegation redemption — see Option A above).
  const routes: RoutesConfig = {};
  for (const cap of VENICE_CAPABILITIES) {
    routes[`GET ${cap.route}`] = {
      accepts: {
        scheme: "exact",
        price: cap.priceUsd,
        network,
        payTo,
        extra: { assetTransferMethod: "erc7710" },
      },
      description: `${cap.name} — Venice ${cap.kind} behind x402 (${cap.priceUsd}/call).`,
    };
  }

  const app = express();
  app.use(cors({ exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"] }));

  // Public discovery — no paywall — so agents can learn the gateway + its menu.
  const catalog = VENICE_CAPABILITIES.map((cap) => ({
    id: cap.id,
    name: cap.name,
    provider: "Venice" as const,
    kind: cap.kind,
    route: cap.route,
    priceUsd: cap.priceUsd,
    description: cap.description,
    examplePrompt: cap.examplePrompt,
    network,
    payTo,
  }));
  const gatewayMenu = {
    id: "venice-gateway",
    name: "Venice AI Gateway (x402)",
    provider: "Venice",
    base: GATEWAY_BASE,
    description:
      "Pay-per-call x402 gateway in front of Venice AI. The buyer passes a prompt " +
      "in the query string; every call is one delegated, budget-capped on-chain settle " +
      "that bridges to Venice's off-chain inference billing.",
    network,
    payTo,
    capabilities: catalog,
  };
  app.get(GATEWAY_BASE, (_req, res) => res.json(gatewayMenu));
  // The canonical catalog the brain reads — one entry per Venice capability.
  app.get("/capabilities", (_req, res) => res.json(catalog));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "authorityos-capabilities", network });
  });

  // ─── Agent work-product marketplace (agent-to-agent x402 economy) ──────────
  // Specialists list their finished work for sale here; a peer agent (typically
  // the Manager) buys it through the SAME x402 paywall machinery as the gateway
  // above — but the `payTo` is an address the SELLING AGENT controls, so the
  // on-chain settle moves USDC between agents, along the org chart.
  const products = new AgentProductRegistry();

  // Public marketplace catalog — discoverable like /capabilities.
  app.get("/agent-products", (_req, res) => {
    res.json(products.list().map((p) => ({ ...p, network })));
  });

  // A generous body limit: a work product embeds the (compacted) data payloads it
  // was built from, which still runs larger than express.json()'s 100kb default.
  app.post("/agent-products", express.json({ limit: "5mb" }), (req, res) => {
    let product;
    try {
      product = products.register(req.body);
    } catch (err) {
      if (err instanceof ProductValidationError) {
        return res.status(400).json({ error: err.message });
      }
      throw err;
    }

    // Mount a real x402 paywall + the resource for this one product. Routes are
    // compiled at middleware construction, so each listing gets its own tiny
    // middleware sharing the already-registered resource server (one extra
    // facilitator sync at most, lazily on first hit).
    const productRoutes: RoutesConfig = {
      [`GET ${product.route}`]: {
        accepts: {
          scheme: "exact",
          price: product.priceUsd,
          network,
          payTo: product.payTo,
          extra: { assetTransferMethod: "erc7710" },
        },
        description: product.description || `Agent work product: ${product.name}`,
      },
    };
    app.get(
      product.route,
      paymentMiddleware(productRoutes, resourceServer, undefined, undefined, syncFacilitatorOnStart),
      (_req2, res2) => {
        res2.json(product.content);
      },
    );

    console.log(
      `[capabilities] agent product listed: "${product.name}" @ ${product.route} ` +
        `(${product.priceUsd} → ${product.payTo})`,
    );
    const { content: _content, ...pub } = product;
    res.status(201).json({ ...pub, network });
  });

  // Paywall the Venice routes. The middleware returns 402 with payment
  // requirements when X-PAYMENT is missing/invalid, and settles on success.
  app.use(paymentMiddleware(routes, resourceServer, undefined, undefined, syncFacilitatorOnStart));

  // The handlers run only after the middleware settled the payment. A Venice
  // failure AFTER a paid request is an inherent pay-then-serve limitation: there
  // is no useful cache for a unique prompt, so a hung/failing Venice degrades to
  // a clear 502 envelope (the buyer's `paidRes.ok` is false → a diagnosable
  // error). A missing/empty prompt is a 400 (the buyer always sends one).
  for (const cap of VENICE_CAPABILITIES) {
    app.get(cap.route, async (req, res) => {
      const prompt = readPrompt(req.query);
      try {
        const image = cap.kind === "image" ? readImageOptions(req.query) : undefined;
        res.json(await gateway.run(cap.kind, prompt, image));
      } catch (err) {
        if (err instanceof VenicePromptError) {
          return res.status(400).json({ error: err.message, capability: cap.id });
        }
        const detail =
          err instanceof VeniceUpstreamError || err instanceof VeniceConfigError
            ? err.message
            : err instanceof Error
              ? err.message
              : String(err);
        console.error(`[capabilities] Venice ${cap.kind} failed:`, detail);
        res.status(502).json({
          error: `Venice ${cap.kind} upstream failed`,
          detail,
          capability: cap.id,
        });
      }
    });
  }

  return app;
}
