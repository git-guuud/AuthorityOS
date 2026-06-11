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
  CAPABILITIES,
  createDataSources,
  type CapabilityDataSource,
  type DataSourceOptions,
} from "./live.js";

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
   * Pre-built live data sources (one per capability id) — lets the boot script
   * warm the cache and tests inject a fake fetch. Defaults to real sources.
   */
  dataSources?: Map<string, CapabilityDataSource>;
  /** Options for the default data sources when `dataSources` isn't given. */
  dataSourceOptions?: DataSourceOptions;
}

/**
 * The x402 capability seller. Each catalog entry is gated by a real x402 paywall
 * (402 challenge → client pays → facilitator verifies + settles → resource is
 * served). An unpaywalled `GET /capabilities` lets a buyer discover the catalog
 * and prices before paying.
 *
 * **Option A — delegated payment (the AuthorityOS thesis).** Capabilities are
 * priced with `assetTransferMethod: "erc7710"`, and the scheme is MetaMask's
 * {@link x402ExactEvmErc7710ServerScheme}. A buyer pays not from its own balance
 * but by *redeeming an ERC-7710 delegation* — the USDC moves from the root
 * MetaMask Smart Account, bounded on-chain by the delegated budget cap. This
 * requires a facilitator that advertises erc7710 support (MetaMask's), not the
 * plain x402.org one.
 */
export function createCapabilityApp(config: CapabilityServerConfig): Express {
  const { payTo, facilitatorUrl, syncFacilitatorOnStart = true } = config;
  const network = config.network as Network;
  const dataSources = config.dataSources ?? createDataSources(config.dataSourceOptions);

  const facilitator =
    config.facilitatorClient ?? new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(
    network,
    new x402ExactEvmErc7710ServerScheme(),
  );

  // One paywalled route per capability, priced in USD (settled in USDC via an
  // ERC-7710 delegation redemption — see the Option A note above).
  const routes: RoutesConfig = {};
  for (const cap of CAPABILITIES) {
    routes[`GET ${cap.route}`] = {
      accepts: {
        scheme: "exact",
        price: cap.priceUsd,
        network,
        payTo,
        extra: { assetTransferMethod: "erc7710" },
      },
      description: cap.description,
    };
  }

  const app = express();
  app.use(cors({ exposedHeaders: ["PAYMENT-REQUIRED", "PAYMENT-RESPONSE"] }));

  // Public catalog — no paywall — so agents can discover what's for sale.
  app.get("/capabilities", (_req, res) => {
    res.json(
      CAPABILITIES.map((c) => ({
        id: c.id,
        name: c.name,
        route: c.route,
        priceUsd: c.priceUsd,
        description: c.description,
        network,
        payTo,
      })),
    );
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, service: "authorityos-capabilities", network });
  });

  // Paywall everything below. The middleware returns 402 with payment
  // requirements when X-PAYMENT is missing/invalid, and settles on success.
  app.use(paymentMiddleware(routes, resourceServer, undefined, undefined, syncFacilitatorOnStart));

  // The handler runs only after the middleware settled the payment, so a
  // bare upstream failure here would break a PAID request — the data source
  // falls back to its last good snapshot (labeled `stale: true`); only an
  // upstream that has NEVER answered reaches the 502 below.
  for (const cap of CAPABILITIES) {
    const source = dataSources.get(cap.id);
    if (!source) throw new Error(`no data source for capability ${cap.id}`);
    app.get(cap.route, async (_req, res) => {
      try {
        res.json(await source.get());
      } catch (err) {
        console.error(`[capabilities] live fetch failed for ${cap.id} (no cache):`, err);
        res.status(502).json({
          error: "upstream data source unavailable and no cached snapshot exists yet",
          capability: cap.id,
        });
      }
    });
  }

  return app;
}
