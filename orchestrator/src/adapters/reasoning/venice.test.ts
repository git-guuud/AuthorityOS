import { describe, expect, it, vi } from "vitest";
import { ReasoningError } from "./core.js";
import { VeniceLLM, VeniceReasoningAdapter } from "./venice.js";

/** Build a fake `fetch` that returns Venice's OpenAI-shaped response. */
function fakeFetch(content: unknown, init: { ok?: boolean; status?: number } = {}) {
  const body = JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] });
  return vi.fn(async () =>
    new Response(body, { status: init.status ?? 200 }),
  ) as unknown as typeof fetch;
}

const OPTS = { apiKey: "vk-test", model: "venice-test", baseUrl: "https://venice.test/v1" };

describe("VeniceLLM (fake fetch — no network)", () => {
  it("POSTs the OpenAI-compatible body and parses the JSON-string content", async () => {
    const fetchImpl = fakeFetch({ summary: "ok", specialists: [] });
    const llm = new VeniceLLM({ ...OPTS, fetchImpl });

    const out = await llm.complete({
      system: "sys",
      user: "usr",
      schema: { type: "object" },
      schemaName: "org_plan",
    });

    expect(out).toEqual({ summary: "ok", specialists: [] });

    const mock = fetchImpl as unknown as ReturnType<typeof vi.fn>;
    const [url, req] = mock.mock.calls[0]!;
    expect(url).toBe("https://venice.test/v1/chat/completions");
    expect(req.headers.Authorization).toBe("Bearer vk-test");
    const sent = JSON.parse(req.body as string);
    expect(sent.model).toBe("venice-test");
    expect(sent.response_format).toEqual({
      type: "json_schema",
      json_schema: { name: "org_plan", schema: { type: "object" } },
    });
    // Neither "sys" nor "usr" mentions JSON, so the adapter appends the nudge
    // (Qwen/json_object backends 400 without the literal word "json").
    expect(sent.messages).toEqual([
      {
        role: "system",
        content: "sys\n\nReturn ONLY a single JSON object that conforms to the provided schema.",
      },
      { role: "user", content: "usr" },
    ]);
  });

  it("does NOT append the JSON nudge when a prompt already mentions json", async () => {
    const fetchImpl = fakeFetch({ ok: true });
    const llm = new VeniceLLM({ ...OPTS, fetchImpl });
    await llm.complete({
      system: "Reply only as JSON matching the schema.",
      user: "usr",
      schema: {},
      schemaName: "x",
    });
    const mock = fetchImpl as unknown as ReturnType<typeof vi.fn>;
    const sent = JSON.parse(mock.mock.calls[0]![1].body as string);
    // Unchanged — exactly one mention of json, no duplicated nudge.
    expect(sent.messages[0].content).toBe("Reply only as JSON matching the schema.");
  });

  it("throws a ReasoningError on a non-2xx Venice response", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response("Insufficient balance", { status: 402 }),
    ) as unknown as typeof fetch;
    const llm = new VeniceLLM({ ...OPTS, fetchImpl });
    await expect(
      llm.complete({ system: "s", user: "u", schema: {}, schemaName: "org_plan" }),
    ).rejects.toThrow(/Venice HTTP 402/);
  });

  it("passes a per-request abort signal and gives up after a hung connection times out", async () => {
    // A fetch that never resolves on its own — only the timeout abort ends it. We
    // honor the injected signal so the call rejects instead of pinning the agent.
    const fetchImpl = vi.fn(
      (_url: string, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;

    const llm = new VeniceLLM({ ...OPTS, fetchImpl, timeoutMs: 5 });
    await expect(
      llm.complete({ system: "s", user: "u", schema: {}, schemaName: "org_plan" }),
    ).rejects.toThrow(/Venice reasoning failed after retry/);

    // A fresh signal per attempt: the retry loop ran twice, each with a signal.
    const mock = fetchImpl as unknown as ReturnType<typeof vi.fn>;
    expect(mock).toHaveBeenCalledTimes(2);
    expect(mock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
  });

  it("requires VENICE_API_KEY and VENICE_MODEL", async () => {
    const fetchImpl = fakeFetch({});
    await expect(
      new VeniceLLM({ model: "m", fetchImpl }).complete({
        system: "s",
        user: "u",
        schema: {},
        schemaName: "x",
      }),
    ).rejects.toThrow(/VENICE_API_KEY/);
    await expect(
      new VeniceLLM({ apiKey: "k", fetchImpl }).complete({
        system: "s",
        user: "u",
        schema: {},
        schemaName: "x",
      }),
    ).rejects.toThrow(/VENICE_MODEL/);
  });

  it("drives the full adapter through Venice onto the port types", async () => {
    const fetchImpl = fakeFetch({
      summary: "Venice-designed org.",
      specialists: [{ role: "Research Agent", objective: "gather", budgetShare: 0.5 }],
    });
    const adapter = new VeniceReasoningAdapter(new VeniceLLM({ ...OPTS, fetchImpl }));

    const graph = await adapter.planOrg({ goal: "g", budget: "40000000" });

    expect(graph.summary).toBe("Venice-designed org.");
    expect(graph.nodes[0]).toEqual({
      id: "research-agent",
      role: "Research Agent",
      objective: "gather",
      budget: "20000000", // 50% of 40 USDC
      dependsOn: [],
      // No grant in the plan → all three (so a current-events agent can web-search).
      capabilities: ["reasoning", "web-search", "image"],
    });
  });
});
