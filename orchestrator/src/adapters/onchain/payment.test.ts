import { describe, expect, it, vi } from "vitest";
import { getAddress } from "viem";
import {
  RealPaymentAdapter,
  atomicUsdcToPriceUsd,
  isRedemptionProvider,
  type RedemptionContext,
  type RedemptionProvider,
} from "./payment.js";

/**
 * The real x402 BUYER, exercised fully offline: an injected `fetch` plays the
 * seller (402 challenge → 200 + settle), and an injected `RedemptionProvider`
 * stands in for the DelegationPort. This proves the sponsor x402 client stack
 * drives a real handshake and that we map a settled payment to a non-mocked
 * receipt — without needing a funded root Smart Account (myTasks.md).
 */

const NETWORK = "eip155:84532";
const ENDPOINT = "https://caps.example/venice/web-search?prompt=p";
const USDC = getAddress("0x036CbD53842c5426634e7929541eC2318f3dCF7e");
const PAYTO = getAddress("0x1111111111111111111111111111111111111111");
const DELEGATOR = getAddress("0x2222222222222222222222222222222222222222");
const MANAGER = getAddress("0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3");
const PERMISSION_CONTEXT = "0xc0ffee" as const;
const SETTLE_HASH = "0xabc123abc123abc123abc123abc123abc123abc123abc123abc123abc123abcd";

/** A canned redemption — what the real DelegationPort would encode (Option A). */
function fakeRedemptions(): RedemptionProvider & { calls: RedemptionContext[] } {
  const calls: RedemptionContext[] = [];
  return {
    calls,
    async buildRedemption(ctx) {
      calls.push(ctx);
      return {
        delegationManager: MANAGER,
        permissionContext: PERMISSION_CONTEXT,
        delegator: DELEGATOR,
      };
    },
  };
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

/** A 402 challenge mirroring our seller: exact/USDC, Option A erc7710. */
function challengeResponse(amount = "500000"): Response {
  const paymentRequired = {
    x402Version: 2,
    resource: { url: ENDPOINT },
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        asset: USDC,
        amount,
        payTo: PAYTO,
        maxTimeoutSeconds: 60,
        extra: { assetTransferMethod: "erc7710" },
      },
    ],
  };
  return new Response(JSON.stringify({ error: "payment required" }), {
    status: 402,
    headers: {
      "PAYMENT-REQUIRED": b64(paymentRequired),
      "content-type": "application/json",
    },
  });
}

/** A settled 200: the resource body + a PAYMENT-RESPONSE carrying the tx hash. */
function paidResponse(success = true): Response {
  const settle = {
    success,
    transaction: SETTLE_HASH,
    network: NETWORK,
    payer: DELEGATOR,
    ...(success ? {} : { errorReason: "insufficient_funds" }),
  };
  return new Response(
    JSON.stringify({ provider: "Venice", kind: "web-search", data: { answer: "ok", citations: [] } }),
    {
      status: 200,
      headers: {
        "PAYMENT-RESPONSE": b64(settle),
        "content-type": "application/json",
      },
    },
  );
}

/** Returns the challenge first, then `paid` once an X-PAYMENT/PAYMENT-SIGNATURE header is present. */
function sellerFetch(paid: () => Response) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({ url: String(input), headers });
    const paying = "PAYMENT-SIGNATURE" in headers || "X-PAYMENT" in headers;
    return paying ? paid() : challengeResponse();
  });
  return { impl: impl as unknown as typeof fetch, requests };
}

describe("RealPaymentAdapter (x402 buyer — Option A)", () => {
  it("runs the 402 → pay → settle handshake and returns a REAL receipt", async () => {
    const redemptions = fakeRedemptions();
    const { impl, requests } = sellerFetch(() => paidResponse());
    const adapter = new RealPaymentAdapter(redemptions, {
      network: NETWORK,
      explorerTxBaseUrl: "https://sepolia.basescan.org/tx/",
      fetchImpl: impl,
    });

    const receipt = await adapter.purchaseCapability({
      missionId: "m1",
      buyerAddress: "0x9999999999999999999999999999999999999999",
      name: "Venice web search",
      endpoint: ENDPOINT,
      maxPrice: "500000",
    });

    // Price comes from the challenge; data is the seller's resource body.
    expect(receipt.price).toBe("500000");
    expect(receipt.data).toMatchObject({ provider: "Venice", kind: "web-search" });

    // A real on-chain settlement — not a stub.
    expect(receipt.tx.mocked).toBe(false);
    expect(receipt.tx.kind).toBe("x402-payment");
    expect(receipt.tx.status).toBe("confirmed");
    expect(receipt.tx.hash).toBe(SETTLE_HASH);
    expect(receipt.tx.explorerUrl).toBe(
      `https://sepolia.basescan.org/tx/${SETTLE_HASH}`,
    );

    // Two requests: the unpaid probe, then the paid retry carrying the payload.
    expect(requests).toHaveLength(2);
    expect(
      "PAYMENT-SIGNATURE" in requests[1]!.headers ||
        "X-PAYMENT" in requests[1]!.headers,
    ).toBe(true);
  });

  it("feeds the buyer's spend into the redemption provider", async () => {
    const redemptions = fakeRedemptions();
    const { impl } = sellerFetch(() => paidResponse());
    const adapter = new RealPaymentAdapter(redemptions, {
      network: NETWORK,
      fetchImpl: impl,
    });

    await adapter.purchaseCapability({
      missionId: "m1",
      buyerAddress: "0x9999999999999999999999999999999999999999",
      name: "Venice web search",
      endpoint: ENDPOINT,
      maxPrice: "500000",
    });

    expect(redemptions.calls).toHaveLength(1);
    expect(redemptions.calls[0]).toMatchObject({
      buyerAddress: "0x9999999999999999999999999999999999999999",
      amount: 500000n,
      asset: USDC,
      payTo: PAYTO,
      network: NETWORK,
    });
  });

  it("encodes the redemption into the sent payment payload", async () => {
    const redemptions = fakeRedemptions();
    const { impl, requests } = sellerFetch(() => paidResponse());
    const adapter = new RealPaymentAdapter(redemptions, {
      network: NETWORK,
      fetchImpl: impl,
    });

    await adapter.purchaseCapability({
      missionId: "m1",
      buyerAddress: "0x9999999999999999999999999999999999999999",
      name: "x",
      endpoint: ENDPOINT,
      maxPrice: "500000",
    });

    const header =
      requests[1]!.headers["PAYMENT-SIGNATURE"] ?? requests[1]!.headers["X-PAYMENT"];
    const payload = JSON.parse(Buffer.from(header!, "base64").toString("utf8"));
    expect(payload.payload).toMatchObject({
      delegationManager: MANAGER,
      permissionContext: PERMISSION_CONTEXT,
      delegator: DELEGATOR,
    });
  });

  it("rejects a first response that is not a 402 challenge", async () => {
    const impl = vi.fn(async () => new Response("ok", { status: 200 }));
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      fetchImpl: impl as unknown as typeof fetch,
    });
    await expect(
      adapter.purchaseCapability({
        missionId: "m1",
        buyerAddress: "0x9999999999999999999999999999999999999999",
        name: "x",
        endpoint: ENDPOINT,
        maxPrice: "500000",
      }),
    ).rejects.toThrow(/expected a 402/i);
  });

  it("refuses to pay above the agent's price ceiling", async () => {
    const { impl } = sellerFetch(() => paidResponse());
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      fetchImpl: impl,
    });
    // Challenge demands 500000; ceiling is 250000.
    await expect(
      adapter.purchaseCapability({
        missionId: "m1",
        buyerAddress: "0x9999999999999999999999999999999999999999",
        name: "Venice web search",
        endpoint: ENDPOINT,
        maxPrice: "250000",
      }),
    ).rejects.toThrow(/exceeds the agent's ceiling/i);
  });

  it("throws when the facilitator does not settle", async () => {
    const { impl } = sellerFetch(() => paidResponse(false));
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      fetchImpl: impl,
    });
    await expect(
      adapter.purchaseCapability({
        missionId: "m1",
        buyerAddress: "0x9999999999999999999999999999999999999999",
        name: "x",
        endpoint: ENDPOINT,
        maxPrice: "500000",
      }),
    ).rejects.toThrow(/did not settle/i);
  });

  it("surfaces the facilitator's invalidReason from a re-issued 402 challenge", async () => {
    // A rejected payment comes back as a fresh 402: body `{}`, and the real
    // reason base64'd into the PAYMENT-REQUIRED header as `error`. The buyer must
    // decode it instead of throwing the opaque "HTTP 402 — {}".
    const reChallenge = () =>
      new Response(JSON.stringify({}), {
        status: 402,
        headers: {
          "PAYMENT-REQUIRED": b64({
            x402Version: 2,
            error: "insufficient_funds",
            accepts: [],
          }),
          "content-type": "application/json",
        },
      });
    const { impl } = sellerFetch(reChallenge);
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      fetchImpl: impl,
    });
    await expect(
      adapter.purchaseCapability({
        missionId: "m1",
        buyerAddress: "0x9999999999999999999999999999999999999999",
        name: "x",
        endpoint: ENDPOINT,
        maxPrice: "500000",
      }),
    ).rejects.toThrow(/failed HTTP 402 — insufficient_funds/i);
  });

  it("omits the explorer link when no base URL is configured", async () => {
    const { impl } = sellerFetch(() => paidResponse());
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      fetchImpl: impl,
    });
    const receipt = await adapter.purchaseCapability({
      missionId: "m1",
      buyerAddress: "0x9999999999999999999999999999999999999999",
      name: "x",
      endpoint: ENDPOINT,
      maxPrice: "500000",
    });
    expect(receipt.tx.explorerUrl).toBeNull();
    expect(receipt.tx.hash).toBe(SETTLE_HASH);
  });
});

describe("RealPaymentAdapter.listWorkProduct (agent-to-agent marketplace)", () => {
  const SELLER = getAddress("0x3333333333333333333333333333333333333333");

  it("POSTs the listing to the marketplace and returns the paywalled endpoint", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const impl = vi.fn(async (input: string | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({ id: "findings-1", route: "/agent-products/findings-1" }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    });
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      marketplaceBaseUrl: "https://caps.example/",
      fetchImpl: impl as unknown as typeof fetch,
    });

    const listing = await adapter.listWorkProduct({
      missionId: "m1",
      sellerAddress: SELLER,
      name: "Trend Specialist — findings",
      description: "Deep-dive trend findings",
      price: "100000",
      content: { findings: "the work" },
    });

    expect(listing).toEqual({
      endpoint: "https://caps.example/agent-products/findings-1",
      price: "100000",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("https://caps.example/agent-products");
    const body = JSON.parse(String(requests[0]!.init?.body));
    // payTo is the SELLING AGENT's own address; price converts to a "$" string.
    expect(body).toEqual({
      name: "Trend Specialist — findings",
      description: "Deep-dive trend findings",
      priceUsd: "$0.1",
      payTo: SELLER,
      content: { findings: "the work" },
    });
  });

  it("throws when the marketplace rejects the listing", async () => {
    const impl = vi.fn(
      async () => new Response(JSON.stringify({ error: "bad payTo" }), { status: 400 }),
    );
    const adapter = new RealPaymentAdapter(fakeRedemptions(), {
      network: NETWORK,
      marketplaceBaseUrl: "https://caps.example",
      fetchImpl: impl as unknown as typeof fetch,
    });
    await expect(
      adapter.listWorkProduct({
        missionId: "m1",
        sellerAddress: SELLER,
        name: "x",
        description: "",
        price: "100000",
        content: {},
      }),
    ).rejects.toThrow(/listing "x" failed HTTP 400/i);
  });

  it("converts atomic USDC to exact $ price strings (no float math)", () => {
    expect(atomicUsdcToPriceUsd("100000")).toBe("$0.1");
    expect(atomicUsdcToPriceUsd("250000")).toBe("$0.25");
    expect(atomicUsdcToPriceUsd("1500000")).toBe("$1.5");
    expect(atomicUsdcToPriceUsd("1000000")).toBe("$1");
    expect(atomicUsdcToPriceUsd("1")).toBe("$0.000001");
  });
});

describe("isRedemptionProvider", () => {
  it("detects an object exposing buildRedemption", () => {
    expect(isRedemptionProvider(fakeRedemptions())).toBe(true);
    expect(isRedemptionProvider({})).toBe(false);
    expect(isRedemptionProvider(null)).toBe(false);
  });
});
