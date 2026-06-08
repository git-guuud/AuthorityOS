import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createCapabilityApp } from "./app.js";
import { CAPABILITIES } from "./canned.js";

const PAYTO = "0x1111111111111111111111111111111111111111";
const NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Base Sepolia USDC

/**
 * Stub facilitator: returns the supported kinds so the resource server can build
 * a 402 challenge offline. verify/settle are unused here — the *paid* happy-path
 * needs a funded buyer wallet (testnet USDC, a myTasks.md item), so we only
 * assert the unpaid 402-challenge contract, which is fully testable.
 */
const stubFacilitator = {
  async getSupported() {
    return {
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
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
  }>;
} {
  const header = res.headers.get("payment-required");
  if (!header) throw new Error("missing payment-required header");
  return JSON.parse(Buffer.from(header, "base64").toString("utf8"));
}

describe("capability catalog (unpaywalled discovery)", () => {
  it("GET /capabilities lists every capability with price + network", async () => {
    const res = await fetch(`${base}/capabilities`);
    expect(res.status).toBe(200);
    const catalog = (await res.json()) as Array<Record<string, unknown>>;
    expect(catalog).toHaveLength(CAPABILITIES.length);
    expect(catalog.map((c) => c.name)).toEqual([
      "Premium Trend Data Feed",
      "Market Analytics",
    ]);
    for (const entry of catalog) {
      expect(entry.network).toBe(NETWORK);
      expect(entry.payTo).toBe(PAYTO);
      expect(String(entry.priceUsd)).toMatch(/^\$/);
    }
  });

  it("GET /health reports the service + network", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, network: NETWORK });
  });
});

describe("x402 paywall — 402 challenge (no payment header)", () => {
  it("trend-data → 402 with exact-scheme USDC requirements priced $0.50 (500000)", async () => {
    const res = await fetch(`${base}/capabilities/trend-data`);
    expect(res.status).toBe(402);
    const { x402Version, accepts } = decodeChallenge(res);
    expect(x402Version).toBe(2);
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).toMatchObject({
      scheme: "exact",
      network: NETWORK,
      amount: "500000", // $0.50 in USDC 6dp
      asset: USDC, // resolved to our configured Base Sepolia USDC
      payTo: PAYTO,
    });
  });

  it("analytics → 402 priced $0.25 (250000) to the same token + payTo", async () => {
    const res = await fetch(`${base}/capabilities/analytics`);
    expect(res.status).toBe(402);
    const { accepts } = decodeChallenge(res);
    expect(accepts[0]).toMatchObject({ amount: "250000", asset: USDC, payTo: PAYTO });
  });

  it("does not leak the resource body before payment", async () => {
    const res = await fetch(`${base}/capabilities/trend-data`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.signals).toBeUndefined();
    expect(body.capability).toBeUndefined();
  });
});

describe("unknown routes", () => {
  it("a non-capability path is a plain 404 (not paywalled)", async () => {
    const res = await fetch(`${base}/capabilities/does-not-exist`);
    expect(res.status).toBe(404);
    expect(res.headers.get("payment-required")).toBeNull();
  });
});
