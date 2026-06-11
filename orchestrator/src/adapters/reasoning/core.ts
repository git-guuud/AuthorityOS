/**
 * Provider-agnostic ReasoningPort core — the real "operating system for
 * organizational design" brain, independent of which LLM runs it.
 *
 * Given a (goal, budget) the Manager designs the institution; given a single
 * agent's subtask it decides that agent's next moves. The plan is genuinely
 * reasoned from the goal — nothing is hard-coded.
 *
 * The LLM is injected as a {@link StructuredLLM} (a JSON-schema-constrained
 * completion). VeniceLLM implements it (see ./venice) — swapping the LLM
 * transport never touches this file, the schemas, the budget math, or the
 * mappers. That is the entire point of the seam.
 *
 * Budget discipline: the LLM returns budget *shares* (fractions), never raw
 * base-unit amounts. We compute the on-chain `TokenAmount` here (basis-point
 * bigint math), so budgets are exact and the model can't emit absurd integers.
 *
 * NOTE: this is the brain only — no TxReceipts, no chain work. But the capability
 * `endpoint` it emits is REAL: it points at the running x402 seller
 * (services/capabilities), because the real buyer (PaymentPort) GETs whatever URL
 * it's handed and expects a 402 challenge. See {@link capabilityEndpoint}.
 */

import type { TokenAmount } from "@authorityos/shared";
import type {
  AgentAction,
  OrgPlan,
  PlanAgentActionsInput,
  PlanOrgInput,
  ReasoningPort,
  SynthesizeReportInput,
  SynthesizedReport,
} from "../../ports/index.js";

/** Raised when an LLM's (schema-constrained) output still fails validation. */
export class ReasoningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReasoningError";
  }
}

// ─── Budget math (deterministic; shares → base-unit TokenAmount) ──────────────

/** Clamp a model-supplied share to a sane [0, 1]. NaN/∞ → 0. */
function clampShare(share: unknown): number {
  const n = typeof share === "number" && Number.isFinite(share) ? share : 0;
  return Math.min(1, Math.max(0, n));
}

/** floor(amount × share) via basis points — no float×bigint imprecision. */
function applyShare(amount: TokenAmount, share: number): TokenAmount {
  const bps = BigInt(Math.round(clampShare(share) * 10_000));
  return ((BigInt(amount) * bps) / 10_000n).toString();
}

// ─── Real seller endpoint resolution (CoinGecko x402 proxy) ───────────────────

/**
 * The running x402 seller's base URL. The capability `endpoint` we emit must be a
 * URL the seller (services/capabilities) actually paywalls, because the real
 * buyer (PaymentPort) GETs whatever URL it's handed and expects a 402 challenge.
 * Defaults to the local capabilities service; override with `CAPABILITIES_BASE_URL`
 * (e.g. when the seller runs on another host in the demo).
 */
export function defaultCapabilitiesBaseUrl(): string {
  const explicit = process.env.CAPABILITIES_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const port = process.env.CAPABILITIES_PORT?.trim() || "4402";
  return `http://localhost:${port}`;
}

/** Public base path of the seller's CoinGecko proxy (mirrors services/capabilities `PROXY_BASE`). */
const COINGECKO_PROXY_BASE = "/coingecko";

/**
 * The CoinGecko datasets the brain may buy through the seller's proxy. The seller
 * is a metered x402 proxy in front of CoinGecko's API (services/capabilities), so
 * the buyer doesn't pick from a fixed menu of reports — it picks the dataset that
 * closes its gap, and we compose the real, allowlisted proxy path. These ids are
 * the enum the model chooses from; {@link buildCoingeckoPath} resolves each onto a
 * path the seller forwards. This is the brain's view of the proxy — the only
 * seller coupling, kept deliberately tiny.
 */
export const COINGECKO_DATASETS = [
  "coins-markets",
  "simple-price",
  "coin-detail",
  "market-chart",
  "trending",
  "categories",
  "global",
] as const;
export type CoinGeckoDatasetId = (typeof COINGECKO_DATASETS)[number];

/** One line of guidance per dataset, surfaced to the model inside the action schema. */
const DATASET_GUIDE: Record<CoinGeckoDatasetId, string> = {
  "coins-markets":
    "top coins by market cap with price/volume/24h+7d change — optional query.category, query.vsCurrency, query.perPage",
  "simple-price":
    "spot price + 24h change for specific coins — REQUIRES query.coinIds (comma-separated, e.g. 'bitcoin,ethereum')",
  "coin-detail": "full profile + market data for ONE coin — REQUIRES query.coinId (e.g. 'bitcoin')",
  "market-chart":
    "historical price/volume series for ONE coin — REQUIRES query.coinId, optional query.days (1–365 or 'max')",
  trending: "the coins trending on CoinGecko right now — no query",
  categories: "market data grouped by category (gaming, AI, RWA, …) — no query",
  global: "global crypto market: total market cap, volume, BTC dominance, DeFi share — no query",
};

/** Typed (optional) parameters the model may attach to a dataset buy. */
export interface DatasetQuery {
  coinId?: string;
  coinIds?: string;
  vsCurrency?: string;
  perPage?: number;
  days?: string | number;
  category?: string;
}

const lower = (s: unknown): string => (typeof s === "string" ? s.toLowerCase().trim() : "");

/** A single CoinGecko coin-id slug (lowercase letters, digits, hyphens) or undefined. */
function sanitizeId(s: unknown): string | undefined {
  const v = lower(s).replace(/[^a-z0-9-]/g, "");
  return v.length ? v : undefined;
}
/** Comma-separated coin ids (for simple-price) or undefined. */
function sanitizeIds(s: unknown): string | undefined {
  const v = lower(s)
    .replace(/[^a-z0-9,-]/g, "")
    .replace(/,+/g, ",")
    .replace(/^,|,$/g, "");
  return v.length ? v : undefined;
}
function sanitizeVs(s: unknown): string {
  const v = lower(s).replace(/[^a-z]/g, "");
  return v.length ? v.slice(0, 10) : "usd";
}
function sanitizePerPage(n: unknown): number {
  const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : 10;
  return Math.min(50, Math.max(1, v));
}
function sanitizeDays(s: unknown): string {
  if (typeof s === "number" && Number.isFinite(s)) {
    return String(Math.min(365, Math.max(1, Math.floor(s))));
  }
  const v = lower(s);
  if (v === "max") return "max";
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? String(Math.min(365, n)) : "30";
}
function sanitizeCategory(s: unknown): string | undefined {
  const v = lower(s)
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return v.length ? v : undefined;
}

/**
 * Resolve a (dataset, query) onto the relative CoinGecko path the seller's proxy
 * forwards. Every branch yields an allowlisted path; an unknown dataset or a
 * dataset missing its required param falls back to `coins/markets`, so the buyer
 * always lands on a real 402 and never a post-payment 404.
 */
export function buildCoingeckoPath(dataset: string, query: DatasetQuery = {}): string {
  const vs = sanitizeVs(query.vsCurrency);
  switch (dataset) {
    case "simple-price": {
      const ids = sanitizeIds(query.coinIds ?? query.coinId);
      if (ids) {
        return `simple/price?ids=${ids}&vs_currencies=${vs}&include_24hr_change=true&include_market_cap=true`;
      }
      break; // missing ids → default markets below
    }
    case "coin-detail": {
      const id = sanitizeId(query.coinId);
      if (id) {
        return `coins/${id}?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false`;
      }
      break;
    }
    case "market-chart": {
      const id = sanitizeId(query.coinId);
      if (id) return `coins/${id}/market_chart?vs_currency=${vs}&days=${sanitizeDays(query.days)}`;
      break;
    }
    case "trending":
      return "search/trending";
    case "categories":
      return "coins/categories?order=market_cap_desc";
    case "global":
      return "global";
    // "coins-markets" and any unknown id fall through to the default below.
  }
  const category = sanitizeCategory(query.category);
  return (
    `coins/markets?vs_currency=${vs}&order=market_cap_desc&per_page=${sanitizePerPage(query.perPage)}` +
    `&page=1&price_change_percentage=24h,7d${category ? `&category=${category}` : ""}`
  );
}

/** Real x402 seller endpoint for a CoinGecko dataset buy (what the buyer will GET). */
export function coingeckoEndpoint(
  baseUrl: string,
  dataset: string,
  query?: DatasetQuery,
): string {
  return `${baseUrl.replace(/\/+$/, "")}${COINGECKO_PROXY_BASE}/${buildCoingeckoPath(dataset, query)}`;
}

/**
 * Back-compat helper for callers that only have a free-text capability name (the
 * single-hop proof / rogue beat in index.ts, which just need *a* real seller URL
 * to point at). The brain proper goes through {@link coingeckoEndpoint} with a
 * model-chosen dataset.
 */
export function capabilityEndpoint(baseUrl: string, _name?: string): string {
  return coingeckoEndpoint(baseUrl, "coins-markets");
}

// ─── JSON schemas handed to the model (structured outputs) ────────────────────

export const ORG_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    summary: {
      type: "string",
      description:
        "One or two sentences: the org you are designing and why (shown in the UI).",
    },
    specialists: {
      type: "array",
      description: "The specialist agents the Manager should create (1–3).",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          role: { type: "string", description: 'e.g. "Research Agent"' },
          objective: {
            type: "string",
            description: "What this specialist is responsible for.",
          },
          budgetShare: {
            type: "number",
            description:
              "Fraction (0–1) of the mission budget delegated to this specialist. Shares should sum to ≤ 1.",
          },
        },
        required: ["role", "objective", "budgetShare"],
      },
    },
  },
  required: ["summary", "specialists"],
} as const;

export const AGENT_ACTIONS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    actions: {
      type: "array",
      description:
        "Ordered actions for this agent. End with exactly one report-done. 0–2 actions before it.",
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", enum: ["buy-capability"] },
              name: {
                type: "string",
                description:
                  'A short product name for this purchase, e.g. "CoinGecko — top gaming tokens". NOT the payment method; never "x402".',
              },
              dataset: {
                type: "string",
                enum: [...COINGECKO_DATASETS],
                description:
                  "Which CoinGecko dataset to pull through the x402 proxy — pick the one that closes your gap: " +
                  COINGECKO_DATASETS.map((d) => `${d} = ${DATASET_GUIDE[d]}`).join("; "),
              },
              query: {
                type: "object",
                additionalProperties: false,
                description:
                  "Optional parameters for the dataset (see the dataset descriptions for which apply).",
                properties: {
                  coinId: { type: "string", description: "A single CoinGecko coin id, e.g. 'bitcoin'." },
                  coinIds: {
                    type: "string",
                    description: "Comma-separated coin ids for simple-price, e.g. 'bitcoin,ethereum'.",
                  },
                  vsCurrency: { type: "string", description: "Quote currency, default 'usd'." },
                  perPage: { type: "number", description: "How many coins for coins-markets (1–50)." },
                  days: { type: "string", description: "Look-back window for market-chart (1–365 or 'max')." },
                  category: {
                    type: "string",
                    description: "Category filter for coins-markets, e.g. 'gaming'.",
                  },
                },
              },
              priceShare: {
                type: "number",
                description: "Fraction (0–1) of this agent's budget to spend on it.",
              },
            },
            required: ["type", "name", "dataset", "priceShare"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", enum: ["spawn-subagent"] },
              role: { type: "string" },
              objective: { type: "string" },
              budgetShare: {
                type: "number",
                description: "Fraction (0–1) of this agent's budget to redelegate to the sub-agent.",
              },
            },
            required: ["type", "role", "objective", "budgetShare"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              type: { type: "string", enum: ["report-done"] },
              summary: { type: "string" },
            },
            required: ["type", "summary"],
          },
        ],
      },
    },
  },
  required: ["actions"],
} as const;

export const REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: {
      type: "string",
      description: "Report title — specific to the mission goal, not generic.",
    },
    summary: {
      type: "string",
      description:
        "Executive summary: 2–4 sentences with the key findings and numbers.",
    },
    sections: {
      type: "array",
      description: "2–5 sections. Every numeric claim must come from a source.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          heading: { type: "string" },
          body: {
            type: "string",
            description:
              "Prose paragraphs (blank-line separated). Cite concrete numbers from the source data.",
          },
          sourceCapabilityIds: {
            type: "array",
            description:
              "The capabilityId of every source whose data backs this section's claims. Use ONLY ids from the provided sources.",
            items: { type: "string" },
          },
        },
        required: ["heading", "body", "sourceCapabilityIds"],
      },
    },
  },
  required: ["title", "summary", "sections"],
} as const;

// ─── Pure mappers: raw model JSON → port types (exported for tests) ───────────

interface RawSpecialist {
  role: string;
  objective: string;
  budgetShare: number;
}
interface RawOrgPlan {
  summary: string;
  specialists: RawSpecialist[];
}

/**
 * Map an LLM's org plan onto {@link OrgPlan}. The Manager holds the full mission
 * budget (it sub-allocates below). Specialist budgets are computed from their
 * shares; if shares sum to > 1 they're normalized so the Manager never
 * sub-delegates more authority than it holds.
 */
export function mapOrgPlan(raw: unknown, missionBudget: TokenAmount): OrgPlan {
  if (!raw || typeof raw !== "object") {
    throw new ReasoningError("org plan: expected an object");
  }
  const { summary, specialists } = raw as Partial<RawOrgPlan>;
  if (typeof summary !== "string" || summary.length === 0) {
    throw new ReasoningError("org plan: missing `summary`");
  }
  if (!Array.isArray(specialists) || specialists.length === 0) {
    throw new ReasoningError("org plan: `specialists` must be a non-empty array");
  }

  const clamped = specialists.map((s) => {
    if (!s || typeof s.role !== "string" || typeof s.objective !== "string") {
      throw new ReasoningError("org plan: specialist missing role/objective");
    }
    return { role: s.role, objective: s.objective, share: clampShare(s.budgetShare) };
  });

  // Normalize so the specialists never collectively exceed the manager's cap.
  const total = clamped.reduce((sum, s) => sum + s.share, 0);
  const scale = total > 1 ? 1 / total : 1;

  return {
    summary,
    managerBudget: missionBudget,
    specialists: clamped.map((s) => ({
      role: s.role,
      objective: s.objective,
      budget: applyShare(missionBudget, s.share * scale),
    })),
  };
}

interface RawAgentBudget {
  allocated: TokenAmount;
}

/**
 * Map an LLM's action list onto {@link AgentAction}[]. Prices/sub-budgets are
 * computed from shares of this agent's allocated budget. Guarantees the list
 * terminates with exactly one report-done (so the engine's spawn queue drains).
 */
export function mapAgentActions(
  raw: unknown,
  budget: RawAgentBudget,
  capabilitiesBaseUrl: string = defaultCapabilitiesBaseUrl(),
): AgentAction[] {
  if (!raw || typeof raw !== "object") {
    throw new ReasoningError("agent actions: expected an object");
  }
  const list = (raw as { actions?: unknown }).actions;
  if (!Array.isArray(list)) {
    throw new ReasoningError("agent actions: `actions` must be an array");
  }

  const out: AgentAction[] = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    const action = a as Record<string, unknown>;
    switch (action.type) {
      case "buy-capability": {
        if (typeof action.name !== "string") {
          throw new ReasoningError("buy-capability: missing `name`");
        }
        // The model picks the CoinGecko dataset (+ optional params); we compose
        // the real, allowlisted proxy URL the x402 buyer will GET. An omitted or
        // unknown dataset falls back to top markets (see buildCoingeckoPath).
        const dataset = typeof action.dataset === "string" ? action.dataset : "coins-markets";
        const query =
          action.query && typeof action.query === "object"
            ? (action.query as DatasetQuery)
            : {};
        out.push({
          type: "buy-capability",
          name: action.name,
          endpoint: coingeckoEndpoint(capabilitiesBaseUrl, dataset, query),
          price: applyShare(budget.allocated, clampShare(action.priceShare)),
        });
        break;
      }
      case "spawn-subagent": {
        if (typeof action.role !== "string" || typeof action.objective !== "string") {
          throw new ReasoningError("spawn-subagent: missing role/objective");
        }
        out.push({
          type: "spawn-subagent",
          role: action.role,
          objective: action.objective,
          budget: applyShare(budget.allocated, clampShare(action.budgetShare)),
        });
        break;
      }
      case "report-done": {
        out.push({
          type: "report-done",
          summary: typeof action.summary === "string" ? action.summary : "Done.",
        });
        break;
      }
      // Unknown action types are ignored (defensive).
    }
  }

  // Terminate at the first report-done; append one if the model omitted it.
  const doneIdx = out.findIndex((a) => a.type === "report-done");
  if (doneIdx === -1) {
    out.push({ type: "report-done", summary: "Done." });
    return out;
  }
  return out.slice(0, doneIdx + 1);
}

interface RawReportSection {
  heading: string;
  body: string;
  sourceCapabilityIds: string[];
}
interface RawReport {
  title: string;
  summary: string;
  sections: RawReportSection[];
}

/**
 * Map an LLM's report onto {@link SynthesizedReport}. Citations are validated
 * against the actual purchased sources: an id the model invented (not among
 * `knownCapabilityIds`) is dropped, so every rendered citation provably resolves
 * to a real purchase (and its x402 settle tx).
 */
export function mapReport(
  raw: unknown,
  knownCapabilityIds: string[],
): SynthesizedReport {
  if (!raw || typeof raw !== "object") {
    throw new ReasoningError("report: expected an object");
  }
  const { title, summary, sections } = raw as Partial<RawReport>;
  if (typeof title !== "string" || title.length === 0) {
    throw new ReasoningError("report: missing `title`");
  }
  if (typeof summary !== "string" || summary.length === 0) {
    throw new ReasoningError("report: missing `summary`");
  }
  if (!Array.isArray(sections) || sections.length === 0) {
    throw new ReasoningError("report: `sections` must be a non-empty array");
  }
  const known = new Set(knownCapabilityIds);

  return {
    title,
    summary,
    sections: sections.map((s) => {
      if (!s || typeof s.heading !== "string" || typeof s.body !== "string") {
        throw new ReasoningError("report: section missing heading/body");
      }
      const cited = Array.isArray(s.sourceCapabilityIds)
        ? s.sourceCapabilityIds.filter(
            (id): id is string => typeof id === "string" && known.has(id),
          )
        : [];
      return { heading: s.heading, body: s.body, sourceCapabilityIds: [...new Set(cited)] };
    }),
  };
}

// ─── The injected LLM seam ────────────────────────────────────────────────────

export interface CompleteArgs {
  system: string;
  user: string;
  schema: unknown;
  schemaName: string;
}

/** A JSON-schema-constrained completion that returns parsed JSON. */
export interface StructuredLLM {
  complete(args: CompleteArgs): Promise<unknown>;
}

// ─── The adapter (provider-agnostic; the LLM is injected) ─────────────────────

const ORG_SYSTEM =
  "You are the Manager Agent in AuthorityOS — an operating system for organizational design. " +
  "Given a goal and a budget, you DESIGN AN INSTITUTION rather than doing the work yourself: " +
  "decide which 1–3 specialist agents to create, what each is responsible for, and how to split " +
  "the budget among them (as fractions of the mission budget, summing to ≤ 1). Keep the org lean " +
  "and purposeful. Reply only via the provided schema.";

const REPORT_SYSTEM =
  "You are the Manager Agent in AuthorityOS writing the mission's final research report. " +
  "You are given the mission goal and the SOURCES: real data payloads the institution purchased " +
  "(each with a capabilityId). Write a concise, professional report that answers the goal using " +
  "ONLY the source data — every numeric claim must come from a source, and each section must list " +
  "the capabilityId of every source it drew from in `sourceCapabilityIds` (only ids that appear in " +
  "the sources). Do not invent data; if the sources can't support a point, say so. " +
  "Reply only via the provided schema.";

const ACTIONS_SYSTEM =
  "You are a specialist agent in AuthorityOS deciding your next moves for your subtask. Your options: " +
  "(1) buy-capability — pull live market data through the institution's x402-gated CoinGecko proxy to " +
  "close a gap in your subtask. Choose the `dataset` that fits your need (and any `query` params it " +
  "takes); x402 is merely HOW you pay for the call on-chain. The `name` is a short product label, never " +
  'the payment rail and never "x402". ' +
  "(2) spawn-subagent — redelegate part of your budget when the subtask deserves its own specialist. " +
  "(3) report-done. Prefer 0–2 actions, then report done. Spend/redelegate conservatively as fractions " +
  "of your own budget. Reply only via the provided schema.";

export interface ReasoningOptions {
  /**
   * The running x402 seller's base URL, handed into the capability `endpoint`s
   * this adapter emits. Defaults to {@link defaultCapabilitiesBaseUrl}
   * (`CAPABILITIES_BASE_URL` or the local seller).
   */
  capabilitiesBaseUrl?: string;
}

/**
 * The real ReasoningPort. Construct it with any {@link StructuredLLM} — see the
 * thin {@link VeniceReasoningAdapter} subclass that wires the default transport.
 */
export class StructuredReasoningAdapter implements ReasoningPort {
  protected readonly capabilitiesBaseUrl: string;

  constructor(
    protected readonly llm: StructuredLLM,
    opts: ReasoningOptions = {},
  ) {
    this.capabilitiesBaseUrl = opts.capabilitiesBaseUrl ?? defaultCapabilitiesBaseUrl();
  }

  async planOrg({ goal, budget }: PlanOrgInput): Promise<OrgPlan> {
    const raw = await this.llm.complete({
      system: ORG_SYSTEM,
      user: `Mission goal: ${goal}\nMission budget (opaque units): ${budget}\nDesign the org.`,
      schema: ORG_PLAN_SCHEMA,
      schemaName: "org_plan",
    });
    return mapOrgPlan(raw, budget);
  }

  async planAgentActions({
    agentRole,
    objective,
    budget,
  }: PlanAgentActionsInput): Promise<AgentAction[]> {
    const raw = await this.llm.complete({
      system: ACTIONS_SYSTEM,
      user:
        `You are the "${agentRole}".\nYour objective: ${objective}\n` +
        `Your delegated budget (opaque units): ${budget.allocated}\nDecide your actions.`,
      schema: AGENT_ACTIONS_SCHEMA,
      schemaName: "agent_actions",
    });
    return mapAgentActions(raw, budget, this.capabilitiesBaseUrl);
  }

  async synthesizeReport({
    goal,
    sources,
  }: SynthesizeReportInput): Promise<SynthesizedReport> {
    // The purchased payloads ARE the prompt: each source is injected verbatim
    // (JSON) under its capabilityId so the model can only cite real purchases.
    const sourcesBlock = sources
      .map(
        (s) =>
          `--- SOURCE capabilityId=${s.capabilityId} ` +
          `name="${s.name}" purchasedBy="${s.buyerRole}" ---\n` +
          JSON.stringify(s.data, null, 2),
      )
      .join("\n\n");

    const raw = await this.llm.complete({
      system: REPORT_SYSTEM,
      user: `Mission goal: ${goal}\n\nSOURCES (purchased data):\n\n${sourcesBlock}\n\nWrite the report.`,
      schema: REPORT_SCHEMA,
      schemaName: "mission_report",
    });
    return mapReport(
      raw,
      sources.map((s) => s.capabilityId),
    );
  }
}
