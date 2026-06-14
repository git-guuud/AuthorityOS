/**
 * The x402-gated **Venice gateway** this service sells. The seller is a metered
 * façade in front of Venice AI: a buyer pays the per-call x402 price (the real
 * 402-challenge → pay → facilitator-settle handshake) and gets back genuine
 * Venice output — a web-searched answer, a reasoned answer, or a generated image.
 *
 * Three capabilities, three Venice endpoints behind one paywall:
 *   - `web-search` → Venice chat completion with live web search (answer + cited sources)
 *   - `reasoning`  → Venice chat completion (a written answer to a prompt)
 *   - `image`      → Venice image generation (a base64 data-URL illustration)
 *
 * Honesty note: the **on-chain settle is real** (Option A — an ERC-7710 delegated,
 * budget-capped USDC payment on Base Sepolia). The gateway then bridges that paid
 * request to Venice's own **off-chain** billing — it genuinely spends our Venice
 * credits with our key. The x402 layer meters access; Venice meters inference.
 *
 * Key safety: `VENICE_API_KEY` rides only in the outbound `Authorization` header.
 * It is never placed in a result envelope and never in an error message (errors
 * surface only Venice's HTTP status + a snippet of *Venice's* response body).
 */

/** The gateway base path; capability routes hang off it (`/venice/<kind>`). */
export const GATEWAY_BASE = "/venice";

export type VeniceCapabilityKind = "web-search" | "reasoning" | "image";

/** Default Venice base URL (OpenAI-compatible v1 surface). */
const VENICE_BASE_URL_DEFAULT = "https://api.venice.ai/api/v1";

/**
 * Default model per capability (live ids confirmed via `/models` 2026-06-13).
 * `zai-org-glm-4.7` is Venice's `default`/`most_intelligent` text model;
 * `z-image-turbo` is its `default`/`fastest` image model. All overridable via env
 * so Task C can pin the strongest model without touching this file.
 */
const REASONING_MODEL_DEFAULT = "zai-org-glm-4.7";
const WEB_SEARCH_MODEL_DEFAULT = "zai-org-glm-4.7";
const IMAGE_MODEL_DEFAULT = "z-image-turbo";

/** One sellable Venice capability — the discovery + pricing metadata. */
export interface VeniceCapabilitySpec {
  /** Stable capability id (used by the brain's `buy-capability` + the ledger). */
  id: string;
  kind: VeniceCapabilityKind;
  name: string;
  description: string;
  /** Public route the buyer GETs (prompt rides in the query string). */
  route: `${typeof GATEWAY_BASE}/${VeniceCapabilityKind}`;
  /** x402 "$" price string for one call. */
  priceUsd: string;
  /** An illustrative prompt for the discovery menu. */
  examplePrompt: string;
}

/**
 * The three capabilities the gateway sells. Per-call prices differ by upstream
 * cost (image generation is dearer than a chat completion). Demo prices — the
 * point is that each call is a real, budget-capped, on-chain settle.
 */
export const VENICE_CAPABILITIES: readonly VeniceCapabilitySpec[] = [
  {
    id: "venice-reasoning",
    kind: "reasoning",
    name: "Venice Reasoning",
    description:
      "A strong open-weight Venice model reasons over your prompt and returns a written answer.",
    route: "/venice/reasoning",
    priceUsd: "$0.05",
    examplePrompt: "Outline the go-to-market risks for a privacy-first AI wallet.",
  },
  {
    id: "venice-web-search",
    kind: "web-search",
    name: "Venice Web Search",
    description:
      "Venice chat with live web search — a current answer plus the sources it cited.",
    route: "/venice/web-search",
    priceUsd: "$0.08",
    examplePrompt: "What are the most recent ERC-7710 delegation tooling releases?",
  },
  {
    id: "venice-image",
    kind: "image",
    name: "Venice Image",
    description:
      "Generate an illustration from a text prompt, returned as a base64 image data URL.",
    route: "/venice/image",
    priceUsd: "$0.10",
    examplePrompt:
      "A clean isometric illustration of an AI agent org chart, blue palette, flat vector.",
  },
];

/** Look up the capability spec for a kind (every kind has exactly one). */
export function capabilityForKind(kind: VeniceCapabilityKind): VeniceCapabilitySpec {
  const spec = VENICE_CAPABILITIES.find((c) => c.kind === kind);
  if (!spec) throw new Error(`no Venice capability for kind "${kind}"`);
  return spec;
}

/** A request with a missing/empty prompt (HTTP 400 at the route). */
export class VenicePromptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VenicePromptError";
  }
}

/** Gateway misconfiguration, e.g. the Venice key is absent (HTTP 502). */
export class VeniceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VeniceConfigError";
  }
}

/** A non-2xx / unusable response from Venice (HTTP 502 at the route). */
export class VeniceUpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "VeniceUpstreamError";
  }
}

/** A web-search source as Venice returns it. */
export interface VeniceCitation {
  title?: string;
  url?: string;
  content?: string;
  date?: string;
}

export type VeniceData =
  | { answer: string }
  | { answer: string; citations: VeniceCitation[] }
  | { imageDataUrl: string; format: string; imageModel: string };

/** The envelope a paid gateway call returns — Venice output under `data` with provenance. */
export interface VeniceResult {
  provider: "Venice";
  capability: string;
  kind: VeniceCapabilityKind;
  model: string;
  prompt: string;
  fetchedAt: string;
  live: true;
  data: VeniceData;
}

export interface VeniceGatewayOptions {
  /** Venice API key. Defaults to `VENICE_API_KEY` at call time. */
  apiKey?: string;
  /** Venice base URL. Defaults to `VENICE_BASE_URL` or the v1 surface. */
  baseUrl?: string;
  reasoningModel?: string;
  webSearchModel?: string;
  imageModel?: string;
  /** Injectable fetch for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-request abort timeout (ms). Default 30s. A hung Venice call must not pin a paid request. */
  timeoutMs?: number;
  /**
   * Max completion tokens for chat calls. Default 2000 — thinking models (e.g.
   * GLM) spend tokens on `<think>` reasoning before the answer, so a tight cap
   * truncates the response to an empty `content`.
   */
  maxTokens?: number;
  /** Image dimensions (1–1280). Default 1024×1024. */
  imageWidth?: number;
  imageHeight?: number;
  /** Image format. Default "webp". */
  imageFormat?: "webp" | "png" | "jpeg";
}

/** Per-call image overrides a buyer may pass in the query string. */
export interface ImageOptions {
  width?: number;
  height?: number;
  format?: "webp" | "png" | "jpeg";
}

const truncate = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Strip chain-of-thought from a thinking model's output. Venice's strongest text
 * models (e.g. GLM) emit reasoning wrapped in `<think>…</think>` before the
 * final answer; a budget-truncated response can leave a dangling unclosed
 * `<think>`. Remove both so the buyer gets the answer, not the scratchpad.
 */
function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, "") // closed think blocks
    .replace(/<think>[\s\S]*$/i, "") // a dangling, truncated think block
    .trim();
}

/**
 * Pull the model's answer out of a chat message, tolerating thinking models.
 * Depending on the model the real answer lands in `content`, or — when the token
 * budget is exhausted mid-reasoning — `content` is empty and the text sits in a
 * separate `reasoning_content` field. Prefer the clean final answer; fall back
 * to the de-thought reasoning so a *paid* call returns real text rather than
 * 502-ing with "no message content".
 */
function extractAnswer(
  message: { content?: unknown; reasoning_content?: unknown } | undefined,
): string {
  const content = typeof message?.content === "string" ? stripThinking(message.content) : "";
  if (content.length > 0) return content;
  const reasoning =
    typeof message?.reasoning_content === "string" ? stripThinking(message.reasoning_content) : "";
  return reasoning;
}

const MIME: Record<string, string> = {
  webp: "image/webp",
  png: "image/png",
  jpeg: "image/jpeg",
};

/**
 * The Venice gateway. Each method calls one Venice endpoint and reshapes the
 * response into a {@link VeniceResult} provenance envelope. The Venice key is
 * read lazily (so the app can construct offline) and never leaves this module.
 */
export class VeniceGateway {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly imageWidth: number;
  private readonly imageHeight: number;
  private readonly imageFormat: "webp" | "png" | "jpeg";

  constructor(private readonly opts: VeniceGatewayOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxTokens = opts.maxTokens ?? 2000;
    this.imageWidth = opts.imageWidth ?? 1024;
    this.imageHeight = opts.imageHeight ?? 1024;
    this.imageFormat = opts.imageFormat ?? "webp";
  }

  /** True when a Venice key is configured (used for an honest boot log — never logs the key). */
  hasKey(): boolean {
    return Boolean(this.apiKey());
  }

  private apiKey(): string | undefined {
    return (this.opts.apiKey ?? process.env.VENICE_API_KEY)?.trim() || undefined;
  }

  private baseUrl(): string {
    return (
      this.opts.baseUrl ?? process.env.VENICE_BASE_URL ?? VENICE_BASE_URL_DEFAULT
    ).replace(/\/+$/, "");
  }

  private model(kind: VeniceCapabilityKind): string {
    if (kind === "reasoning") {
      return this.opts.reasoningModel ?? process.env.VENICE_REASONING_MODEL ?? REASONING_MODEL_DEFAULT;
    }
    if (kind === "web-search") {
      return this.opts.webSearchModel ?? process.env.VENICE_WEB_SEARCH_MODEL ?? WEB_SEARCH_MODEL_DEFAULT;
    }
    return this.opts.imageModel ?? process.env.VENICE_IMAGE_MODEL ?? IMAGE_MODEL_DEFAULT;
  }

  /** Dispatch one paid capability call to Venice and wrap it with provenance. */
  async run(
    kind: VeniceCapabilityKind,
    prompt: string,
    image?: ImageOptions,
  ): Promise<VeniceResult> {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new VenicePromptError("a non-empty `prompt` query parameter is required");
    }
    const model = this.model(kind);
    const fetchedAt = new Date().toISOString();
    const base = { provider: "Venice" as const, capability: capabilityForKind(kind).id, kind, model, prompt, fetchedAt, live: true as const };

    if (kind === "image") {
      const data = await this.generateImage(prompt, model, image);
      return { ...base, data };
    }
    const { answer, citations } = await this.chat(prompt, model, kind === "web-search");
    const data: VeniceData =
      kind === "web-search" ? { answer, citations } : { answer };
    return { ...base, data };
  }

  /** POST to a Venice endpoint with the Bearer key + an abort timeout; parse JSON. */
  private async post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const apiKey = this.apiKey();
    if (!apiKey) {
      throw new VeniceConfigError(
        "VENICE_API_KEY is not set — the gateway has no Venice credentials",
      );
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl()}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Network error / timeout — surface a clean message (the request, which
      // carries the key, is never included).
      throw new VeniceUpstreamError(
        502,
        `Venice ${path} request failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const text = await res.text();
    if (!res.ok) {
      // Echo only Venice's status + a snippet of ITS body (never our request).
      throw new VeniceUpstreamError(res.status, `Venice ${path} → HTTP ${res.status}: ${truncate(text, 300)}`);
    }
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new VeniceUpstreamError(502, `Venice ${path} returned a non-JSON body`);
    }
  }

  /** A Venice chat completion (optionally with live web search). */
  private async chat(
    prompt: string,
    model: string,
    webSearch: boolean,
  ): Promise<{ answer: string; citations: VeniceCitation[] }> {
    const body: Record<string, unknown> = {
      model,
      messages: [
        {
          role: "system",
          content:
            "You are a precise research assistant for an autonomous agent. " +
            "Answer the user's prompt directly, concisely, and factually.",
        },
        { role: "user", content: prompt },
      ],
      temperature: 0.3,
      max_tokens: this.maxTokens,
    };
    if (webSearch) {
      body.venice_parameters = { enable_web_search: "on", enable_web_citations: true };
    }

    const json = await this.post("/chat/completions", body);
    const choices = json.choices as Array<{ message?: { content?: unknown; reasoning_content?: unknown; venice_parameters?: { web_search_citations?: unknown } } }> | undefined;
    const message = choices?.[0]?.message;
    const answer = extractAnswer(message);
    if (answer.length === 0) {
      throw new VeniceUpstreamError(502, "Venice chat returned no message content");
    }
    // Citations may sit at the top level or on the choice message, depending on model.
    const top = (json.venice_parameters as { web_search_citations?: unknown } | undefined)?.web_search_citations;
    const onMsg = message?.venice_parameters?.web_search_citations;
    const raw = (Array.isArray(top) ? top : Array.isArray(onMsg) ? onMsg : []) as VeniceCitation[];
    return { answer, citations: raw };
  }

  /** A Venice image generation; returns the first image as a data URL. */
  private async generateImage(
    prompt: string,
    model: string,
    image?: ImageOptions,
  ): Promise<{ imageDataUrl: string; format: string; imageModel: string }> {
    const format = image?.format ?? this.imageFormat;
    const body = {
      model,
      prompt,
      width: image?.width ?? this.imageWidth,
      height: image?.height ?? this.imageHeight,
      format,
      safe_mode: true,
      hide_watermark: false,
    };
    const json = await this.post("/image/generate", body);
    const images = json.images as unknown;
    const b64 = Array.isArray(images) ? images[0] : undefined;
    if (typeof b64 !== "string" || b64.length === 0) {
      throw new VeniceUpstreamError(502, "Venice image generation returned no image");
    }
    const mime = MIME[format] ?? "image/webp";
    return { imageDataUrl: `data:${mime};base64,${b64}`, format, imageModel: model };
  }
}
