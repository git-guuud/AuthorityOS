/**
 * Venice provider for the ReasoningPort — the sponsor-track brain.
 *
 * Venice is OpenAI-compatible: a `/chat/completions` POST with
 * `response_format: { type: "json_schema", json_schema: {...} }`, returning the
 * JSON as a string in `choices[0].message.content` (same shape proven by
 * spikes/venice.ts). One retry for transient blips.
 *
 * This uses the Bearer `VENICE_API_KEY` path. Funding that key's balance via the
 * on-chain x402 showpiece (Base mainnet, real USDC) is a separate concern — it
 * changes how the balance is topped up, not how inference is called here.
 *
 * Caveat: Venice's structured-output adherence is not guaranteed, which is
 * exactly why the core mappers validate + the client retries. If the action
 * schema's `anyOf` union is rejected by a given Venice model, flatten it; the
 * org schema (no `anyOf`) is the safe path.
 */

import {
  ReasoningError,
  StructuredReasoningAdapter,
  type CompleteArgs,
  type ReasoningOptions,
  type StructuredLLM,
} from "./core.js";

export interface VeniceLLMOptions {
  apiKey?: string;
  baseUrl?: string;
  /**
   * Pin one model for ALL tiers (overrides the per-tier env split). Mostly for
   * tests; production leaves it unset and uses the multi-model split below.
   */
  model?: string;
  /** Strong model for org design + report writing (`modelTier: "strong"`). */
  strongModel?: string;
  /** Cheaper/faster model for per-agent action planning (`modelTier: "fast"`). */
  fastModel?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Per-request timeout (ms) before the call is aborted. A slow/hung Venice
   * connection must NOT block an agent at "working" forever (it stalls the whole
   * multi-agent graph, since `planAgentActions` is awaited inline). Default 30s,
   * override via `VENICE_TIMEOUT_MS`. Each retry attempt gets a fresh window.
   */
  timeoutMs?: number;
}

export class VeniceLLM implements StructuredLLM {
  constructor(private readonly opts: VeniceLLMOptions = {}) {}

  /**
   * The multi-model Venice split (a Venice-track point). Org design + report
   * writing (`strong`) run the strongest open model; per-agent action planning
   * (`fast`) runs a cheaper/faster one — so the institution thinks hard where it
   * matters and stays cheap on grunt work. A single pinned `model`/`VENICE_MODEL`
   * still works (it wins for every tier). Resolution per tier:
   *   strong → strongModel | VENICE_PLAN_MODEL  → VENICE_MODEL → fast fallback
   *   fast   → fastModel   | VENICE_AGENT_MODEL  → VENICE_MODEL → strong fallback
   */
  private modelFor(tier: CompleteArgs["modelTier"]): string | undefined {
    if (this.opts.model) return this.opts.model;
    const base = process.env.VENICE_MODEL?.trim() || undefined;
    const strong =
      this.opts.strongModel ?? process.env.VENICE_PLAN_MODEL?.trim() ?? base;
    const fast =
      this.opts.fastModel ?? process.env.VENICE_AGENT_MODEL?.trim() ?? base;
    return tier === "fast" ? (fast ?? strong) : (strong ?? fast);
  }

  async complete(args: CompleteArgs): Promise<unknown> {
    const apiKey = this.opts.apiKey ?? process.env.VENICE_API_KEY;
    const baseUrl =
      this.opts.baseUrl ?? process.env.VENICE_BASE_URL ?? "https://api.venice.ai/api/v1";
    const model = this.modelFor(args.modelTier);
    const doFetch = this.opts.fetchImpl ?? fetch;
    const timeoutMs =
      this.opts.timeoutMs ?? (Number(process.env.VENICE_TIMEOUT_MS) || 30_000);

    if (!apiKey) throw new ReasoningError("VENICE_API_KEY is not set");
    if (!model) {
      throw new ReasoningError(
        "no Venice model configured — set VENICE_MODEL (or VENICE_PLAN_MODEL + VENICE_AGENT_MODEL for the multi-model split)",
      );
    }

    // Some Venice-routed models (notably Qwen, the "Algo" backend) silently fall
    // back to `response_format: json_object` and then HTTP 400 unless the literal
    // word "json" appears somewhere in the messages. Our schema-constrained
    // prompts don't naturally contain it, so guarantee it — without disturbing a
    // prompt that already mentions JSON.
    const mentionsJson = /json/i.test(args.system) || /json/i.test(args.user);
    const systemContent = mentionsJson
      ? args.system
      : `${args.system}\n\nReturn ONLY a single JSON object that conforms to the provided schema.`;

    const body = JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemContent },
        { role: "user", content: args.user },
      ],
      temperature: 0.2,
      response_format: {
        type: "json_schema",
        json_schema: { name: args.schemaName, schema: args.schema },
      },
    });

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await doFetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body,
          // Fresh per attempt: abort a hung connection so a stalled Venice call
          // can't pin an agent (and the whole org graph) at "working" forever.
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text();
        if (!res.ok) {
          throw new ReasoningError(`Venice HTTP ${res.status}: ${text.slice(0, 300)}`);
        }
        const content = JSON.parse(text)?.choices?.[0]?.message?.content;
        if (typeof content !== "string") {
          throw new ReasoningError("Venice: response had no message content");
        }
        return JSON.parse(content); // schema-constrained JSON string
      } catch (err) {
        lastErr = err;
      }
    }
    throw new ReasoningError(`Venice reasoning failed after retry: ${String(lastErr)}`);
  }
}

/** ReasoningPort backed by Venice (sponsor track). */
export class VeniceReasoningAdapter extends StructuredReasoningAdapter {
  constructor(llm: StructuredLLM = new VeniceLLM(), opts: ReasoningOptions = {}) {
    super(llm, opts);
  }
}
