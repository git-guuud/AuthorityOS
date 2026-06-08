import cors from "cors";
import express, { type Express } from "express";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import {
  HTTPFacilitatorClient,
  type FacilitatorClient,
  type RoutesConfig,
} from "@x402/core/server";
import { CAPABILITIES } from "./canned.js";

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
}

/**
 * The x402 capability seller. Each catalog entry is gated by a real x402 paywall
 * (402 challenge → client pays → facilitator verifies + settles → resource is
 * served). An unpaywalled `GET /capabilities` lets a buyer discover the catalog
 * and prices before paying.
 */
export function createCapabilityApp(config: CapabilityServerConfig): Express {
  const { payTo, facilitatorUrl, syncFacilitatorOnStart = true } = config;
  const network = config.network as Network;

  const facilitator =
    config.facilitatorClient ?? new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitator).register(
    network,
    new ExactEvmScheme(),
  );

  // One paywalled route per capability, priced in USD (settled in USDC).
  const routes: RoutesConfig = {};
  for (const cap of CAPABILITIES) {
    routes[`GET ${cap.route}`] = {
      accepts: { scheme: "exact", price: cap.priceUsd, network, payTo },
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

  for (const cap of CAPABILITIES) {
    app.get(cap.route, (_req, res) => res.json(cap.data));
  }

  return app;
}
