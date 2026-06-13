import cors from "cors";
import express, { type Express } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { x402ExactEvmErc7710ServerScheme } from "@metamask/x402";
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
  type RoutesConfig,
} from "@x402/core/server";
import {
  CoinGeckoProxy,
  DisallowedPathError,
  PROXY_BASE,
  PROXY_DATASETS,
  PROXY_PRICE_USD,
  type ProxyOptions,
} from "./live.js";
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
   * Pre-built CoinGecko proxy — lets tests inject a fake fetch and the boot
   * script tune timeouts/key. Defaults to a real proxy from {@link proxyOptions}.
   */
  proxy?: CoinGeckoProxy;
  /** Options for the default proxy when `proxy` isn't given. */
  proxyOptions?: ProxyOptions;
  /** Flat per-call price (x402 "$" string). Defaults to {@link PROXY_PRICE_USD}. */
  proxyPrice?: string;
}

/**
 * The x402 CoinGecko proxy seller. A single wildcard route `GET ${PROXY_BASE}/*`
 * is gated by a real x402 paywall (402 challenge → client pays → facilitator
 * verifies + settles → resource is served); the buyer chooses which CoinGecko
 * dataset it pulls by the path it requests. An unpaywalled `GET ${PROXY_BASE}`
 * (and `/capabilities`) lets a buyer discover the menu and price before paying.
 *
 * **Option A — delegated payment (the AuthorityOS thesis).** The route is priced
 * with `assetTransferMethod: "erc7710"`, and the scheme is MetaMask's
 * {@link x402ExactEvmErc7710ServerScheme}. A buyer pays not from its own balance
 * but by *redeeming an ERC-7710 delegation* — the USDC moves from the root
 * MetaMask Smart Account, bounded on-chain by the delegated budget cap. This
 * requires a facilitator that advertises erc7710 support (MetaMask's), not the
 * plain x402.org one.
 */
export function createCapabilityApp(config: CapabilityServerConfig): Express {
  const { payTo, facilitatorUrl, syncFacilitatorOnStart = true } = config;
  const network = config.network as Network;
  const proxy = config.proxy ?? new CoinGeckoProxy(config.proxyOptions);
  const proxyPrice = config.proxyPrice ?? PROXY_PRICE_USD;
  const proxyRoute = `${PROXY_BASE}/*`;

  const facilitator =
    config.facilitatorClient ?? new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(
    network,
    new x402ExactEvmErc7710ServerScheme(),
  );

  // One paywalled wildcard route for the whole CoinGecko proxy, priced in USD
  // (settled in USDC via an ERC-7710 delegation redemption — see Option A above).
  const routes: RoutesConfig = {
    [`GET ${proxyRoute}`]: {
      accepts: {
        scheme: "exact",
        price: proxyPrice,
        network,
        payTo,
        extra: { assetTransferMethod: "erc7710" },
      },
      description: `Metered CoinGecko market-data proxy (${proxyPrice}/call).`,
    },
  };

  const app = express();
  app.use(cors({ exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"] }));

  // Public discovery — no paywall — so agents can learn the proxy + its menu.
  const discovery = {
    id: "coingecko",
    name: "CoinGecko Market Data (x402 proxy)",
    provider: "CoinGecko",
    route: proxyRoute,
    priceUsd: proxyPrice,
    description:
      "Pay-per-call proxy for CoinGecko's public market-data API. The buyer chooses " +
      "the dataset by path; every call is one delegated, budget-capped x402 settle.",
    network,
    payTo,
    datasets: PROXY_DATASETS,
  };
  app.get(PROXY_BASE, (_req, res) => res.json(discovery));
  // Kept for back-compat discovery: a one-entry catalog wrapping the proxy.
  app.get("/capabilities", (_req, res) => res.json([discovery]));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "authorityos-capabilities", network });
  });

  // ─── Agent work-product marketplace (agent-to-agent x402 economy) ──────────
  // Specialists list their finished work for sale here; a peer agent (typically
  // the Manager) buys it through the SAME x402 paywall machinery as the proxy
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

  // Paywall the proxy. The middleware returns 402 with payment requirements when
  // X-PAYMENT is missing/invalid, and settles on success.
  app.use(paymentMiddleware(routes, resourceServer, undefined, undefined, syncFacilitatorOnStart));

  // The handler runs only after the middleware settled the payment, so a bare
  // upstream failure here would break a PAID request — the proxy falls back to
  // that path's last good snapshot (labeled `stale: true`); a disallowed path is
  // a 400 (the brain only emits allowlisted paths) and an upstream that has NEVER
  // answered reaches the 502 below.
  app.get(`${PROXY_BASE}/*`, async (req, res) => {
    const rawPath = (req.params as Record<string, string>)[0] ?? "";
    const qIndex = req.originalUrl.indexOf("?");
    const query = qIndex >= 0 ? req.originalUrl.slice(qIndex + 1) : "";
    try {
      res.json(await proxy.fetchDataset(rawPath, query));
    } catch (err) {
      if (err instanceof DisallowedPathError) {
        return res.status(400).json({ error: err.message, path: rawPath });
      }
      console.error(`[capabilities] CoinGecko proxy failed for ${rawPath} (no cache):`, err);
      res.status(502).json({
        error: "CoinGecko upstream unavailable and no cached snapshot exists yet",
        path: rawPath,
      });
    }
  });

  return app;
}
