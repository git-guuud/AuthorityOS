import { describe, expect, it, vi } from "vitest";
import {
  capabilityForKind,
  VeniceConfigError,
  VeniceGateway,
  VenicePromptError,
  VeniceUpstreamError,
  VENICE_CAPABILITIES,
} from "./venice.js";

const KEY = "sk-venice-super-secret-do-not-leak";

/** A Venice chat-completion response (optionally with web-search citations). */
function chatResponse(content: string, citations?: unknown) {
  return {
    id: "cmpl-1",
    choices: [{ message: { content } }],
    ...(citations ? { venice_parameters: { web_search_citations: citations } } : {}),
  };
}

/** A Venice image-generation response (one base64 image). */
function imageResponse(b64: string) {
  return { id: "img-1", images: [b64], timing: { inferenceDuration: 1.2 } };
}

/** Fake fetch serving canned upstream JSON by URL substring; records the last request. */
function fakeFetch(
  routes: Record<string, unknown>,
): { fetchImpl: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    for (const [match, data] of Object.entries(routes)) {
      if (url.includes(match)) {
        return new Response(JSON.stringify(data), {
          headers: { "content-type": "application/json" },
        });
      }
    }
    throw new Error(`unmatched url: ${url}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function lastBody(calls: Array<{ init?: RequestInit }>): Record<string, unknown> {
  return JSON.parse(String(calls.at(-1)?.init?.body));
}

describe("VENICE_CAPABILITIES", () => {
  it("exposes exactly the three Venice capabilities with distinct routes + prices", () => {
    expect(VENICE_CAPABILITIES.map((c) => c.kind).sort()).toEqual([
      "image",
      "reasoning",
      "web-search",
    ]);
    const routes = VENICE_CAPABILITIES.map((c) => c.route);
    expect(new Set(routes).size).toBe(3);
    for (const cap of VENICE_CAPABILITIES) {
      expect(cap.route).toBe(`/venice/${cap.kind}`);
      expect(cap.priceUsd).toMatch(/^\$\d+(\.\d+)?$/);
      expect(capabilityForKind(cap.kind)).toBe(cap);
    }
  });
});

describe("VeniceGateway.run — reasoning", () => {
  it("calls /chat/completions and wraps the answer with provenance", async () => {
    const { fetchImpl, calls } = fakeFetch({
      "/chat/completions": chatResponse("A budget-capped delegation bounds the blast radius."),
    });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl, reasoningModel: "test-reasoner" });
    const result = await gw.run("reasoning", "Why do budget caps matter?");

    expect(result.provider).toBe("Venice");
    expect(result.capability).toBe("venice-reasoning");
    expect(result.kind).toBe("reasoning");
    expect(result.model).toBe("test-reasoner");
    expect(result.live).toBe(true);
    expect(result.data).toEqual({
      answer: "A budget-capped delegation bounds the blast radius.",
    });

    // The request carries the Bearer key + the chosen model; web search is OFF.
    const headers = calls.at(-1)?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${KEY}`);
    const body = lastBody(calls);
    expect(body.model).toBe("test-reasoner");
    expect(body.venice_parameters).toBeUndefined();
    expect((body.messages as Array<{ content: string }>).at(-1)?.content).toBe(
      "Why do budget caps matter?",
    );
  });
});

describe("VeniceGateway.run — thinking models", () => {
  it("strips a <think> block and returns only the final answer", async () => {
    const { fetchImpl } = fakeFetch({
      "/chat/completions": chatResponse(
        "<think>Let me consider budget caps and blast radius…</think>\nCaps bound the blast radius.",
      ),
    });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const result = await gw.run("reasoning", "Why do budget caps matter?");
    expect(result.data).toEqual({ answer: "Caps bound the blast radius." });
  });

  it("falls back to reasoning_content when content is empty (budget truncated)", async () => {
    const { fetchImpl } = fakeFetch({
      "/chat/completions": {
        id: "cmpl-1",
        choices: [{ message: { content: "", reasoning_content: "Caps bound the blast radius." } }],
      },
    });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const result = await gw.run("reasoning", "Why do budget caps matter?");
    expect(result.data).toEqual({ answer: "Caps bound the blast radius." });
  });

  it("502s only when BOTH content and reasoning_content are empty", async () => {
    const { fetchImpl } = fakeFetch({
      "/chat/completions": { id: "cmpl-1", choices: [{ message: { content: "", reasoning_content: "" } }] },
    });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const err = await gw.run("reasoning", "x").catch((e) => e);
    expect(err).toBeInstanceOf(VeniceUpstreamError);
    expect(String(err)).toMatch(/no message content/);
  });

  it("requests a generous default token budget so thinking is not truncated", async () => {
    const { fetchImpl, calls } = fakeFetch({ "/chat/completions": chatResponse("ok") });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    await gw.run("reasoning", "hi");
    expect(lastBody(calls).max_tokens).toBe(2000);
  });
});

describe("VeniceGateway.run — web-search", () => {
  it("enables web search and returns the answer + citations", async () => {
    const citations = [
      { title: "ERC-7710", url: "https://eips.ethereum.org/EIPS/eip-7710", content: "…", date: "2026" },
    ];
    const { fetchImpl, calls } = fakeFetch({
      "/chat/completions": chatResponse("Latest tooling: smart-accounts-kit 1.6.", citations),
    });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl, webSearchModel: "test-search" });
    const result = await gw.run("web-search", "Recent ERC-7710 releases?");

    expect(result.capability).toBe("venice-web-search");
    expect(result.kind).toBe("web-search");
    expect(result.data).toEqual({
      answer: "Latest tooling: smart-accounts-kit 1.6.",
      citations,
    });

    // The web-search switch is set in venice_parameters.
    const body = lastBody(calls);
    expect(body.model).toBe("test-search");
    expect(body.venice_parameters).toMatchObject({ enable_web_search: "on" });
  });

  it("tolerates a web-search response with no citations (empty array)", async () => {
    const { fetchImpl } = fakeFetch({ "/chat/completions": chatResponse("answer, no sources") });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const result = await gw.run("web-search", "anything");
    expect(result.data).toEqual({ answer: "answer, no sources", citations: [] });
  });
});

describe("VeniceGateway.run — image", () => {
  it("calls /image/generate and returns a usable base64 data URL", async () => {
    const b64 = Buffer.from("fake-image-bytes").toString("base64");
    const { fetchImpl, calls } = fakeFetch({ "/image/generate": imageResponse(b64) });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl, imageModel: "test-image" });
    const result = await gw.run("image", "an org chart", { format: "png", width: 512, height: 512 });

    expect(result.capability).toBe("venice-image");
    expect(result.kind).toBe("image");
    expect(result.data).toEqual({
      imageDataUrl: `data:image/png;base64,${b64}`,
      format: "png",
      imageModel: "test-image",
    });

    const body = lastBody(calls);
    expect(body).toMatchObject({
      model: "test-image",
      prompt: "an org chart",
      width: 512,
      height: 512,
      format: "png",
    });
  });

  it("throws a labeled upstream error when no image comes back", async () => {
    const { fetchImpl } = fakeFetch({ "/image/generate": { id: "x", images: [] } });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    await expect(gw.run("image", "x")).rejects.toBeInstanceOf(VeniceUpstreamError);
  });
});

describe("safety + resilience", () => {
  it("NEVER leaks the API key in the result envelope", async () => {
    const { fetchImpl } = fakeFetch({ "/chat/completions": chatResponse("ok") });
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const result = await gw.run("reasoning", "hello");
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("does not leak the key in an upstream error message", async () => {
    const fetchImpl = (async () =>
      new Response("upstream boom", { status: 500 })) as typeof fetch;
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    const err = await gw.run("reasoning", "hello").catch((e) => e);
    expect(err).toBeInstanceOf(VeniceUpstreamError);
    expect((err as VeniceUpstreamError).status).toBe(500);
    expect(String(err)).not.toContain(KEY);
  });

  it("treats a non-2xx Venice response as a labeled failure", async () => {
    const fetchImpl = (async () =>
      new Response('{"error":"Insufficient USD or Diem balance"}', { status: 402 })) as typeof fetch;
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    await expect(gw.run("reasoning", "hi")).rejects.toThrow(/HTTP 402/);
  });

  it("rejects an empty prompt before touching the network", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("should not be called");
    }) as unknown as typeof fetch;
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl });
    await expect(gw.run("reasoning", "   ")).rejects.toBeInstanceOf(VenicePromptError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("fails with a config error when no Venice key is set", async () => {
    const fetchImpl = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    const gw = new VeniceGateway({ apiKey: "", fetchImpl });
    // hasKey() reflects the missing credential...
    expect(gw.hasKey()).toBe(false);
    // ...and a real call refuses rather than hitting Venice unauthenticated.
    const prevEnv = process.env.VENICE_API_KEY;
    delete process.env.VENICE_API_KEY;
    try {
      await expect(gw.run("reasoning", "hi")).rejects.toBeInstanceOf(VeniceConfigError);
    } finally {
      if (prevEnv !== undefined) process.env.VENICE_API_KEY = prevEnv;
    }
  });

  it("aborts a hung upstream via the request timeout", async () => {
    const fetchImpl = ((_input: string | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof fetch;
    const gw = new VeniceGateway({ apiKey: KEY, fetchImpl, timeoutMs: 25 });
    await expect(gw.run("reasoning", "hi")).rejects.toThrow(/timeout|timed out|abort|failed/i);
  });
});
