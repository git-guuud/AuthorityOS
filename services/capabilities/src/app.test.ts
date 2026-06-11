import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createCapabilityApp } from "./app.js";
import { CoinGeckoProxy, PROXY_DATASETS } from "./live.js";

/** A CoinGecko proxy whose fetch never hits the network (every test stops at the 402). */
function offlineProxy(): CoinGeckoProxy {
  return new CoinGeckoProxy({
    fetchImpl: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
  });
}

const PAYTO = "0x1111111111111111111111111111111111111111";
const NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC

/** A MetaMask-facilitator address (advertised for erc7710 delegation redemption). */
const FACILITATOR_ADDR = "0xB01caEa8c6C47bbf4F4b4c5080Ca642043359C2E";

/**
 * Stub facilitator mirroring MetaMask's Base Sepolia `/supported`: it advertises
 * the `exact` scheme with the `erc7710` asset-transfer method + facilitator
 * addresses, so the resource server builds the delegated-payment 402 challenge
 * offline. verify/settle are unused — the *paid* happy-path (redeeming a real
 * delegation, USDC moving from the root Smart Account) needs that account funded
 * with testnet USDC (a myTasks.md item), so we assert only the 402 contract.
 */
const stubFacilitator = {
  async getSupported() {
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: "exact",
          network: NETWORK,
          extra: {
            assetTransferMethods: ["eip3009", "permit2", "erc7710"],
            facilitatorAddresses: [FACILITATOR_ADDR],
          },
        },
      ],
      extensions: [],
      signers: {},
    };
  },
  async verify() {
    throw new Error("verify not exercised in tests");
  },
  async settle() {
    throw new Error("settle not exercised in tests");
  },
} as never;

let server: Server;
let base: string;

beforeAll(async () => {
  const app = createCapabilityApp({
    payTo: PAYTO,
    facilitatorUrl: "https://x402.org/facilitator",
    network: NETWORK,
    facilitatorClient: stubFacilitator,
    // Live-upstream fetches never run in these tests (every request stops at
    // the 402 challenge), but inject a failing fetch so an accidental paid
    // path can't silently hit the real internet from the suite.
    proxy: offlineProxy(),
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  const { port } = server.address() as AddressInfo;
  base = `http://localhost:${port}`;
});

afterAll(() => {
  server?.close();
});

/** Decode the x402 v2 base64 `payment-required` challenge header. */
function decodeChallenge(res: Response): {
  x402Version: number;
  accepts: Array<{
    scheme: string;
    network: string;
    amount: string;
    asset: string;
    payTo: string;
    extra?: { assetTransferMethod?: string; facilitatorAddresses?: string[] };
  }>;
} {
  const header = res.headers.get("payment-required");
  if (!header) throw new Error("missing payment-required header");
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
}

describe("proxy discovery (unpaywalled)", () => {
  it("GET /capabilities wraps the proxy as a one-entry catalog with price + network", async () => {
    const res = await fetch(`${base}/capabilities`);
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as Array<Record<string, unknown>>;
    expect(catalog).toHaveLength(1);
    expect(catalog[0]).toMatchObject({
      id: "coingecko",
      provider: "CoinGecko",
      network: NETWORK,
      payTo: PAYTO,
      priceUsd: "$0.05",
    });
    expect(String(catalog[0]!.route)).toBe("/coingecko/*");
  });

  it("GET /coingecko returns the dataset menu", async () => {
    const res = await fetch(`${base}/coingecko`);
    expect(res.status).toBe(200);
    const menu = (await res.json()) as { datasets: unknown[]; priceUsd: string };
    expect(menu.datasets).toHaveLength(PROXY_DATASETS.length);
    expect(menu.priceUsd).toBe("$0.05");
  });

  it("GET /health reports the service + network", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, network: NETWORK });
  });
});

describe("x402 paywall — 402 challenge (no payment header)", () => {
  it("any /coingecko/* path → 402 with exact-scheme USDC requirements priced $0.05 (50000)", async () => {
    const res = await fetch(`${base}/coingecko/coins/markets?vs_currency=usd`);
    expect(res.status).toBe(402);
    const { x402Version, accepts } = decodeChallenge(res);
    expect(x402Version).toBe(2);
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({
      scheme: "exact",
      network: NETWORK,
      amount: "50000", // $0.05 in USDC 6dp
      asset: USDC, // resolved to our configured Base Sepolia USDC
      payTo: PAYTO,
    });
  });

  it("advertises Option A delegated payment (erc7710 + facilitator addresses)", async () => {
    const res = await fetch(`${base}/coingecko/global`);
    const { accepts } = decodeChallenge(res);
    // The buyer must pay by redeeming an ERC-7710 delegation, not from its own
    // balance — this is what makes every spend a real delegated, budget-capped one.
    expect(accepts[0]?.extra?.assetTransferMethod).toBe("erc7710");
    expect(accepts[0]?.extra?.facilitatorAddresses).toContain(FACILITATOR_ADDR);
  });

  it("paywalls a different dataset path at the same flat price + payTo", async () => {
    const res = await fetch(`${base}/coingecko/search/trending`);
    expect(res.status).toBe(402);
    const { accepts } = decodeChallenge(res);
    expect(accepts[0]).toMatchObject({ amount: "50000", asset: USDC, payTo: PAYTO });
  });

  it("does not leak the resource body before payment", async () => {
    const res = await fetch(`${base}/coingecko/coins/markets`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.data).toBeUndefined();
    expect(body.provider).toBeUndefined();
  });
});

describe("unknown routes", () => {
  it("a path outside the proxy is a plain 404 (not paywalled)", async () => {
    const res = await fetch(`${base}/not-the-proxy`);
    expect(res.status).toBe(404);
    expect(res.headers.get("payment-required")).toBeNull();
  });
});

// ─── Agent work-product marketplace (agent-to-agent x402 economy) ─────────────

/** The selling AGENT's address — the settle pays out here, not to the service. */
const AGENT_PAYTO = "0x2222222222222222222222222222222222222222";
const SETTLE_TX = `0x${"ab".repeat(32)}`;

/**
 * A facilitator stub that VERIFIES and SETTLES (offline), so the full paid
 * round-trip on a dynamically registered agent-product route is provable
 * without funds: 402 → pay → verify → handler → settle → content + settle tx.
 */
const settlingFacilitator = {
  async getSupported() {
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: "exact",
          network: NETWORK,
          extra: {
            assetTransferMethods: ["eip3009", "permit2", "erc7710"],
            facilitatorAddresses: [FACILITATOR_ADDR],
          },
        },
      ],
      extensions: [],
      signers: {},
    };
  },
  async verify() {
    return { isValid: true, payer: AGENT_PAYTO };
  },
  async settle() {
    return {
      success: true,
      transaction: SETTLE_TX,
      network: NETWORK,
      payer: AGENT_PAYTO,
    };
  },
} as never;

describe("agent work-product marketplace", () => {
  let marketServer: Server;
  let marketBase: string;

  beforeAll(async () => {
    const app = createCapabilityApp({
      payTo: PAYTO,
      facilitatorUrl: "https://x402.org/facilitator",
      network: NETWORK,
      facilitatorClient: settlingFacilitator,
      proxy: offlineProxy(),
    });
    await new Promise<void>((resolve) => {
      marketServer = app.listen(0, resolve);
    });
    const { port } = marketServer.address() as AddressInfo;
    marketBase = `http://localhost:${port}`;
  });

  afterAll(() => {
    marketServer?.close();
  });

  async function register(body: unknown): Promise<Response> {
    return fetch(`${marketBase}/agent-products`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("registers a product and lists it in the public catalog (content not leaked)", async () => {
    const res = await register({
      name: "Trend Specialist Findings",
      description: "Findings section sold by the Trend Specialist",
      priceUsd: "$0.10",
      payTo: AGENT_PAYTO,
      content: { secret: "paywalled work product" },
    });
    expect(res.status).toBe(201);
    const product = (await res.json()) as Record<string, unknown>;
    expect(String(product.route)).toMatch(/^\/agent-products\//);
    expect(product.payTo).toBe(AGENT_PAYTO);
    expect(product.priceUsd).toBe("$0.10");
    expect(product.content).toBeUndefined();

    const catalog = (await (await fetch(`${marketBase}/agent-products`)).json()) as Array<
      Record<string, unknown>
    >;
    const listed = catalog.find((p) => p.id === product.id);
    expect(listed).toBeDefined();
    expect(listed!.payTo).toBe(AGENT_PAYTO);
    expect(listed!.content).toBeUndefined();
  });

  it("paywalls the registered route: 402 priced at the product price, payTo = the AGENT", async () => {
    const res = await register({
      name: "Research Agent Findings",
      priceUsd: "$0.10",
      payTo: AGENT_PAYTO,
      content: { findings: "secret" },
    });
    const { route } = (await res.json()) as { route: string };

    const challenge = await fetch(`${marketBase}${route}`);
    expect(challenge.status).toBe(402);
    const { accepts } = decodeChallenge(challenge);
    expect(accepts[0]).toMatchObject({
      scheme: "exact",
      network: NETWORK,
      amount: "100000", // $0.10 in USDC 6dp
      asset: USDC,
      payTo: AGENT_PAYTO, // ← the selling agent, NOT the service wallet
    });
    expect(accepts[0]?.extra?.assetTransferMethod).toBe("erc7710");
    const body = (await challenge.json()) as Record<string, unknown>;
    expect(body.findings).toBeUndefined();
  });

  it("serves the work product after a settled payment (full paid round-trip)", async () => {
    const content = { product: "findings", numbers: [1, 2, 3] };
    const res = await register({
      name: "Writer Agent Findings",
      priceUsd: "$0.10",
      payTo: AGENT_PAYTO,
      content,
    });
    const { route } = (await res.json()) as { route: string };

    // 1. Unpaid → 402 challenge.
    const challenge = await fetch(`${marketBase}${route}`);
    expect(challenge.status).toBe(402);
    const { accepts } = decodeChallenge(challenge);

    // 2. Pay: echo the accepted requirements back as an x402 v2 payment payload
    //    (the stub facilitator verifies + settles it).
    const payment = Buffer.from(
      JSON.stringify({ x402Version: 2, accepted: accepts[0], payload: {} }),
    ).toString("base64");
    const paid = await fetch(`${marketBase}${route}`, {
      headers: { "payment-signature": payment },
    });
    expect(paid.status).toBe(200);
    expect(await paid.json()).toEqual(content);

    // 3. The settle response header carries the on-chain tx.
    const settleHeader = paid.headers.get("payment-response");
    expect(settleHeader).toBeTruthy();
    const settle = JSON.parse(Buffer.from(settleHeader!, "base64").toString("utf8"));
    expect(settle).toMatchObject({ success: true, transaction: SETTLE_TX });
  });

  it.each<Record<string, unknown>>([
    { priceUsd: "$0.10", payTo: AGENT_PAYTO, content: {} }, // missing name
    { name: "X", priceUsd: "0.10", payTo: AGENT_PAYTO, content: {} }, // price missing $
    { name: "X", priceUsd: "$0.10", payTo: "0x123", content: {} }, // bad payTo
    { name: "X", priceUsd: "$0.10", payTo: AGENT_PAYTO }, // missing content
  ])("rejects a malformed registration (%#)", async (body) => {
    const res = await register(body);
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toBeTruthy();
  });

  it("an unregistered product id is a plain 404 (not paywalled)", async () => {
    const res = await fetch(`${marketBase}/agent-products/never-listed-99`);
    expect(res.status).toBe(404);
    expect(res.headers.get("payment-required")).toBeNull();
  });
});
