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

import type { OrgGraph, OrgNode, TokenAmount } from "@authorityos/shared";
import type {
  AgentAction,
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
 * The seller's flat per-call price for the CoinGecko proxy, in token base units.
 * Mirrors services/capabilities `PROXY_PRICE_USD` ($0.05), settled in USDC (6dp)
 * → 50000.
 *
 * The proxy is a METERED service: every allowlisted call costs the same posted
 * fee regardless of dataset, so the brain neither negotiates nor guesses a price
 * — the agent simply pays the fee, bounded on-chain by its delegated budget cap.
 * We carry this KNOWN fee on each buy action so the buyer's price ceiling equals
 * the real charge (never below it — a model-guessed fraction could fall under the
 * flat fee and wrongly reject a payable call) and the engine accounts it exactly.
 * Override with `CAPABILITIES_CALL_PRICE` (base units) if the seller's price or
 * asset decimals change.
 */
export function coingeckoCallPrice(): TokenAmount {
  const override = process.env.CAPABILITIES_CALL_PRICE?.trim();
  return override && /^\d+$/.test(override) ? override : "50000";
}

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

/**
 * The CoinGecko coin-id slugs the brain is allowed to ask for by name. These are
 * stable, well-known CoinGecko ids (top assets by market cap) — NOT free text.
 *
 * Why a fixed set: the coin-id datasets (`coin-detail`, `market-chart`,
 * `simple-price`) embed the id directly in the upstream path (`coins/<id>`). A
 * made-up slug like `ai-crypto-2026` is allowlisted by *shape* yet 404s at
 * CoinGecko — and because the x402 settle already happened, that 404 lands on a
 * PAID request. Constraining the model to real ids (schema enum) and re-checking
 * here (defense in depth) keeps the invariant that a paid call never 404s:
 * {@link buildCoingeckoPath} drops any unknown id and falls back to `coins/markets`,
 * which is always valid. Coins outside this set are still reachable indirectly via
 * the no-id datasets (coins-markets/categories/trending/global).
 */
export const KNOWN_COIN_IDS = [
  "bitcoin",
  "ethereum",
  "tether",
  "binancecoin",
  "solana",
  "usd-coin",
  "ripple",
  "cardano",
  "avalanche-2",
  "dogecoin",
  "tron",
  "chainlink",
  "polkadot",
  "matic-network",
  "wrapped-bitcoin",
  "shiba-inu",
  "litecoin",
  "dai",
  "bitcoin-cash",
  "uniswap",
  "stellar",
  "monero",
  "ethereum-classic",
  "cosmos",
  "hedera-hashgraph",
  "filecoin",
  "internet-computer",
  "aptos",
  "near",
  "arbitrum",
  "optimism",
  "vechain",
  "maker",
  "the-graph",
  "aave",
  "injective-protocol",
  "render-token",
  "sui",
  "pepe",
  "tezos",
  "algorand",
  "sei-network",
  "immutable-x",
  "lido-dao",
  "crypto-com-chain",
  "leo-token",
  "fantom",
  "kaspa",
  "mantle",
  "blockstack",
  "bittensor",
  "worldcoin-wld",
  "fetch-ai",
  "akash-network",
] as const;
const KNOWN_COIN_ID_SET: ReadonlySet<string> = new Set(KNOWN_COIN_IDS);

/**
 * Real CoinGecko *category ids* the `coins-markets` filter accepts. Like coin ids,
 * the category id is embedded in the upstream request (`&category=<id>`), and an
 * unrecognized one 404s — e.g. `category=ai` (CoinGecko's id is
 * `artificial-intelligence`). The brain tends to emit the short, human term, so we
 * resolve through {@link CATEGORY_ALIASES} and require the result to be in this
 * set; anything we can't resolve is dropped (plain top markets, never a 404).
 */
const KNOWN_CATEGORY_IDS = [
  "artificial-intelligence",
  "ai-agents",
  "gaming",
  "meme-token",
  "real-world-assets-rwa",
  "decentralized-finance-defi",
  "layer-1",
  "layer-2",
  "non-fungible-tokens-nft",
  "stablecoins",
  "smart-contract-platform",
  "decentralized-exchange",
  "privacy-coins",
  "oracle",
  "metaverse",
  "liquid-staking-tokens",
] as const;
const KNOWN_CATEGORY_SET: ReadonlySet<string> = new Set(KNOWN_CATEGORY_IDS);

/** Common short terms the model uses → the real CoinGecko category id. */
const CATEGORY_ALIASES: Readonly<Record<string, string>> = {
  ai: "artificial-intelligence",
  "ai-agent": "ai-agents",
  agents: "ai-agents",
  defi: "decentralized-finance-defi",
  nft: "non-fungible-tokens-nft",
  nfts: "non-fungible-tokens-nft",
  rwa: "real-world-assets-rwa",
  "real-world-assets": "real-world-assets-rwa",
  meme: "meme-token",
  memes: "meme-token",
  memecoin: "meme-token",
  memecoins: "meme-token",
  "meme-coin": "meme-token",
  "meme-coins": "meme-token",
  "meme-tokens": "meme-token",
  gamefi: "gaming",
  "play-to-earn": "gaming",
  p2e: "gaming",
  dex: "decentralized-exchange",
  l1: "layer-1",
  layer1: "layer-1",
  l2: "layer-2",
  layer2: "layer-2",
  stablecoin: "stablecoins",
  privacy: "privacy-coins",
  oracles: "oracle",
  "liquid-staking": "liquid-staking-tokens",
};

/** One line of guidance per dataset, surfaced to the model inside the action schema. */
const DATASET_GUIDE: Record<CoinGeckoDatasetId, string> = {
  "coins-markets":
    "coins by market cap with price/volume/24h+7d change — set query.category to focus a SECTOR (e.g. artificial-intelligence, ai-agents, gaming, decentralized-finance-defi, real-world-assets-rwa, meme-token); also optional query.vsCurrency, query.perPage",
  "simple-price":
    "spot price + 24h change for specific coins — REQUIRES query.coinIds (comma-separated REAL slugs, e.g. 'bitcoin,ethereum')",
  "coin-detail":
    "full profile + market data for ONE coin — REQUIRES query.coinId, a real well-known slug (e.g. 'bitcoin'); for a coin you're unsure of, use coins-markets instead",
  "market-chart":
    "historical price/volume series for ONE coin — REQUIRES query.coinId (a real slug), optional query.days (1–365 or 'max')",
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

/**
 * Resolve one model-supplied coin id to a KNOWN, real CoinGecko slug, or
 * `undefined`. Charset-sanitizes first, then requires membership in
 * {@link KNOWN_COIN_ID_SET} — an invented slug (e.g. `ai-crypto-2026`) resolves
 * to `undefined` so the caller falls back to a route that can't 404.
 */
function sanitizeId(s: unknown): string | undefined {
  const v = lower(s).replace(/[^a-z0-9-]/g, "");
  return v.length && KNOWN_COIN_ID_SET.has(v) ? v : undefined;
}
/** Comma-separated KNOWN coin ids (for simple-price); unknown ids are dropped. */
function sanitizeIds(s: unknown): string | undefined {
  const ids = lower(s)
    .replace(/[^a-z0-9,-]/g, "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0 && KNOWN_COIN_ID_SET.has(id));
  return ids.length ? [...new Set(ids)].join(",") : undefined;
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
/**
 * Resolve a model-supplied category term to a REAL CoinGecko category id, or
 * `undefined`. Normalizes to a slug, accepts it directly if it's already a known
 * id, otherwise maps common short terms via {@link CATEGORY_ALIASES}. An
 * unrecognized term yields `undefined` so the caller drops the filter (valid top
 * markets) rather than emitting a 404-bound `&category=<bogus>`.
 */
function sanitizeCategory(s: unknown): string | undefined {
  const v = lower(s)
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  if (!v.length) return undefined;
  if (KNOWN_CATEGORY_SET.has(v)) return v;
  return CATEGORY_ALIASES[v];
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
                  coinId: {
                    type: "string",
                    enum: [...KNOWN_COIN_IDS],
                    description:
                      "A single CoinGecko coin id for coin-detail/market-chart — MUST be one of the listed ids (real CoinGecko slugs). For a coin not listed, use coins-markets/categories instead.",
                  },
                  coinIds: {
                    type: "string",
                    description:
                      "Comma-separated CoinGecko coin ids for simple-price, e.g. 'bitcoin,ethereum'. Use only real, well-known slugs; unknown ids are ignored.",
                  },
                  vsCurrency: { type: "string", description: "Quote currency, default 'usd'." },
                  perPage: { type: "number", description: "How many coins for coins-markets (1–50)." },
                  days: { type: "string", description: "Look-back window for market-chart (1–365 or 'max')." },
                  category: {
                    type: "string",
                    description:
                      "Category filter for coins-markets. Use a known CoinGecko theme: " +
                      KNOWN_CATEGORY_IDS.join(", ") +
                      " (short terms like 'ai', 'defi', 'nft', 'rwa', 'meme' are mapped). An unknown category is ignored.",
                  },
                },
              },
            },
            required: ["type", "name", "dataset"],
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
        "Executive summary: 2–4 sentences leading with the key findings and concrete numbers (named tokens/entities with their figures).",
    },
    sections: {
      type: "array",
      description:
        "2–4 focused sections, each grounded in concrete numbers from the sources. Omit any section you cannot back with source data — no speculative or boilerplate filler.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          heading: { type: "string" },
          body: {
            type: "string",
            description:
              "Prose paragraphs (blank-line separated) naming specific tokens/entities and their actual figures from the sources. Format readably ($5.7B, 117.3%). No claim without a number behind it.",
          },
          sourceCapabilityIds: {
            type: "array",
            description:
              "ONLY the capabilityIds whose numbers actually appear in THIS section (ids from the provided sources only) — not every source.",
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

/** Stable, unique node id from a role label (the engine's graph edges need ids). */
function slugify(role: string, fallback: string): string {
  const slug = role
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug.length > 0 ? slug : fallback;
}

/**
 * Map an LLM's org plan onto an {@link OrgGraph}. The Manager holds the full
 * mission budget (it sub-allocates below). Specialist budgets are computed from
 * their shares; if shares sum to > 1 they're normalized so the Manager never
 * sub-delegates more authority than it holds.
 *
 * NOTE (pivot staging): this maps the current flat ORG_PLAN_SCHEMA onto a FLAT
 * graph (each specialist a node with no `dependsOn`/`spawnOnDiscovery`/`gate`) —
 * a valid graph the engine executes as a fan-out. Teaching the live brain to
 * design true dependency/growth/gate graphs (a richer schema + prompt) is the
 * next task; the mock adapter already emits the full reasoned DAG. Either way the
 * engine validates the graph and falls back if it's unexecutable.
 */
export function mapOrgGraph(raw: unknown, missionBudget: TokenAmount): OrgGraph {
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

  const usedIds = new Set<string>();
  const nodes: OrgNode[] = clamped.map((s, i) => {
    let id = slugify(s.role, `node-${i}`);
    while (usedIds.has(id)) id = `${id}-${i}`; // keep ids unique (edges need them)
    usedIds.add(id);
    return {
      id,
      role: s.role,
      objective: s.objective,
      budget: applyShare(missionBudget, s.share * scale),
      dependsOn: [],
      capabilities: ["reasoning"],
    };
  });

  return { summary, managerBudget: missionBudget, nodes };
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
  callPrice: TokenAmount = coingeckoCallPrice(),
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
        // The proxy is a flat-fee metered service — the price is the seller's
        // posted fee, NOT a model-chosen share (a fraction could fall below the
        // fee and wrongly reject a payable call). The agent's real bound is its
        // delegated budget cap, enforced on-chain and by the engine pre-flight.
        out.push({
          type: "buy-capability",
          name: action.name,
          endpoint: coingeckoEndpoint(capabilitiesBaseUrl, dataset, query),
          price: callPrice,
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

// ─── Source compaction for the report prompt ─────────────────────────────────
//
// CoinGecko payloads are large: a full `coins/{id}` profile carries multi-language
// descriptions, link/image blobs, exchange tickers, and per-currency price maps
// (~60 currencies); `market_chart` returns hundreds of [timestamp, value] points.
// Injecting several of these verbatim blows past the model's context window
// (Venice: 131k tokens). We compact each payload to the fields a market report
// actually cites — numbers — while keeping it REAL (no fabricated data): bulky
// non-numeric fields are dropped, per-currency maps reduced to a few quote
// currencies, long arrays capped, and chart series downsampled. A hard total
// char budget is the final backstop so the prompt always fits.

/** Bulky / non-numeric CoinGecko fields a market report never cites. */
const DROP_SOURCE_KEYS: ReadonlySet<string> = new Set([
  "image",
  "thumb",
  "small",
  "large",
  "sparkline_in_7d",
  "sparkline",
  "localization",
  "description",
  "tickers",
  "status_updates",
  "links",
  "community_data",
  "developer_data",
  "ico_data",
  "public_notice",
  "additional_notices",
  "detail_platforms",
  "platforms",
  "roi",
]);

/** Quote currencies kept when a per-currency number map is reduced. */
const KEEP_CURRENCIES: ReadonlySet<string> = new Set(["usd", "btc", "eth"]);

const MAX_SOURCE_ARRAY = 25;
const MAX_CHART_POINTS = 24;
const MAX_SOURCE_STRING = 280;
/** Total budget (chars) for ALL compacted sources in one report prompt (~20k tokens). */
const MAX_TOTAL_SOURCE_CHARS = 80_000;

/** A `{ usd: …, eur: …, btc: …, … }`-style map of many numeric quote entries. */
function looksLikeCurrencyMap(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o);
  return (
    keys.length > KEEP_CURRENCIES.size &&
    keys.every((k) => /^[a-z]{2,6}$/.test(k)) &&
    keys.some((k) => typeof o[k] === "number")
  );
}

/** A series of `[timestamp, value]` pairs (e.g. market_chart prices/volumes). */
function isNumberPairArray(a: unknown[]): boolean {
  return (
    a.length > 0 &&
    a.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === "number")
  );
}

/**
 * Recursively shrink a CoinGecko payload to the citable essentials. Pure and
 * shape-agnostic: drops {@link DROP_SOURCE_KEYS}, reduces per-currency maps to
 * {@link KEEP_CURRENCIES}, caps arrays at {@link MAX_SOURCE_ARRAY}, downsamples
 * `[ts, value]` series to {@link MAX_CHART_POINTS}, and trims long strings.
 * Exported for tests.
 */
export function compactSourceData(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_SOURCE_STRING ? `${value.slice(0, MAX_SOURCE_STRING)}…` : value;
  }
  if (Array.isArray(value)) {
    if (isNumberPairArray(value) && value.length > MAX_CHART_POINTS) {
      const step = (value.length - 1) / (MAX_CHART_POINTS - 1);
      const points: unknown[] = [];
      for (let i = 0; i < MAX_CHART_POINTS; i++) points.push(value[Math.round(i * step)]);
      return points;
    }
    const capped = value.slice(0, MAX_SOURCE_ARRAY).map((v) => compactSourceData(v));
    if (value.length > MAX_SOURCE_ARRAY) {
      capped.push(`…(+${value.length - MAX_SOURCE_ARRAY} more omitted)`);
    }
    return capped;
  }
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (looksLikeCurrencyMap(o)) {
      const reduced: Record<string, unknown> = {};
      for (const k of KEEP_CURRENCIES) if (k in o) reduced[k] = o[k];
      return reduced;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      if (DROP_SOURCE_KEYS.has(k)) continue;
      out[k] = compactSourceData(v);
    }
    return out;
  }
  return value;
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
  "the budget among them (as fractions of the mission budget, summing to ≤ 1). Make each specialist's " +
  "objective CONCRETE and tied to the goal's actual subject (the sector, coins, or theme it names) so " +
  "they gather data specific to the mission, not generic market overviews. Keep the org lean and " +
  "purposeful. Reply only via the provided schema.";

const REPORT_SYSTEM =
  "You are the Manager Agent in AuthorityOS writing the mission's final research report. You are given " +
  "the mission goal and the SOURCES: real data payloads the institution purchased (each with a " +
  "capabilityId). Write a concise, professional report that answers the goal using ONLY the source data. " +
  "Rules: " +
  "(1) BE SPECIFIC AND DATA-DRIVEN. Name individual tokens/entities and quote their ACTUAL figures from " +
  "the sources — e.g. 'Chainlink (LINK) leads at a $5.7B market cap, +4.2% on the day'. Call out notable " +
  "individual data points (largest by cap, biggest 24h/7d movers, standouts) rather than vague " +
  "dataset-wide ranges; cite several distinct tokens, not just two or three. " +
  "(2) NO FILLER. Every section must rest on concrete numbers from the sources. Do NOT add generic, " +
  "speculative, or boilerplate sections (e.g. 'technological advancements', 'applications', 'future " +
  "outlook') that the data cannot back — if the sources don't support a point, omit it. Prefer fewer, " +
  "fully-supported sections over padding. " +
  "(3) FORMAT FIGURES FOR HUMANS: market caps as $5.7B / $440M, prices with sensible precision, and " +
  "percentages to at most one decimal (117.3%, not 117.29831%). " +
  "(4) CITATIONS: in each section's `sourceCapabilityIds`, list ONLY the sources whose numbers actually " +
  "appear in that section (ids from the provided sources only) — do not staple every source onto every " +
  "section. " +
  "Do not invent data. Reply only via the provided schema.";

const ACTIONS_SYSTEM =
  "You are a specialist agent in AuthorityOS deciding your next moves for your subtask. Your options: " +
  "(1) buy-capability — pull live market data through the institution's x402-gated CoinGecko proxy to " +
  "close a gap in your subtask. Buy data SPECIFIC to the mission, not generic top markets: if the " +
  "mission targets a SECTOR (AI, AI agents, gaming, DeFi, RWA, memes, …), use dataset coins-markets with " +
  "query.category set to that sector; if it concerns NAMED coins, use simple-price/coin-detail with their " +
  "ids. Reserve plain top markets / global / trending for genuinely market-wide questions. The `dataset` " +
  "and `query` you pick decide what real data backs the final report — choose what directly answers your " +
  "objective. x402 is merely HOW you pay on-chain; the `name` is a short product label, never the payment " +
  'rail and never "x402". ' +
  "(2) spawn-subagent — redelegate part of your budget when the subtask deserves its own specialist. " +
  "(3) report-done. Prefer 0–2 actions, then report done. Each proxy call costs a small flat fee drawn " +
  "from your delegated budget; redelegate conservatively as a fraction of that budget. " +
  "Reply only via the provided schema.";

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

  async planOrg({ goal, budget }: PlanOrgInput): Promise<OrgGraph> {
    const raw = await this.llm.complete({
      system: ORG_SYSTEM,
      user: `Mission goal: ${goal}\nMission budget (opaque units): ${budget}\nDesign the org.`,
      schema: ORG_PLAN_SCHEMA,
      schemaName: "org_plan",
    });
    return mapOrgGraph(raw, budget);
  }

  async planAgentActions({
    agentRole,
    objective,
    budget,
    missionGoal,
    dependencies,
  }: PlanAgentActionsInput): Promise<AgentAction[]> {
    // Thread upstream dependencies' findings in as context — so a downstream
    // agent plans having SEEN what it depends on, not blind.
    const upstream =
      dependencies && dependencies.length > 0
        ? "\nUpstream findings you can build on:\n" +
          dependencies
            .map((d) => `- ${d.role} (${d.objective}): ${d.summary}`)
            .join("\n") +
          "\n"
        : "";
    const raw = await this.llm.complete({
      system: ACTIONS_SYSTEM,
      user:
        (missionGoal ? `Overall mission: ${missionGoal}\n` : "") +
        `You are the "${agentRole}".\nYour objective: ${objective}\n` +
        `Your delegated budget (opaque units): ${budget.allocated}\n` +
        upstream +
        "Decide your actions — buy data that directly answers the mission, not generic top markets.",
      schema: AGENT_ACTIONS_SCHEMA,
      schemaName: "agent_actions",
    });
    return mapAgentActions(raw, budget, this.capabilitiesBaseUrl);
  }

  async synthesizeReport({
    goal,
    sources,
  }: SynthesizeReportInput): Promise<SynthesizedReport> {
    // The purchased payloads ARE the prompt: each source is injected (as JSON)
    // under its capabilityId so the model can only cite real purchases. CoinGecko
    // payloads are large, so each is compacted to its citable numbers first
    // ({@link compactSourceData}).
    //
    // Dedup by payload: agents re-pull the same dataset (the seller's 60s cache
    // returns byte-identical bytes) and the Manager's work products re-embed the
    // specialists' purchases — so the same data arrives several times under
    // different capabilityIds. Feeding every copy wastes the context budget (each
    // duplicate shrinks the per-source cap and truncates the real data) and makes
    // the model staple the same sources onto every section. We keep the FIRST
    // source for each distinct compacted payload; the dropped duplicates are
    // identical data, and their purchases still show in the on-chain ledger.
    const uniqueSources: Array<{ capabilityId: string; name: string; buyerRole: string; json: string }> =
      [];
    const seen = new Set<string>();
    for (const s of sources) {
      const json = JSON.stringify(compactSourceData(s.data), null, 2);
      if (seen.has(json)) continue;
      seen.add(json);
      uniqueSources.push({ capabilityId: s.capabilityId, name: s.name, buyerRole: s.buyerRole, json });
    }

    // A shared char budget caps every (deduped) source so the whole prompt fits
    // the model's context window even with many sources.
    const perSourceCap = Math.max(
      2_000,
      Math.floor(MAX_TOTAL_SOURCE_CHARS / Math.max(1, uniqueSources.length)),
    );
    const sourcesBlock = uniqueSources
      .map((s) => {
        const body =
          s.json.length > perSourceCap
            ? `${s.json.slice(0, perSourceCap)}\n…(truncated to fit context)`
            : s.json;
        return (
          `--- SOURCE capabilityId=${s.capabilityId} ` +
          `name="${s.name}" purchasedBy="${s.buyerRole}" ---\n${body}`
        );
      })
      .join("\n\n");

    const raw = await this.llm.complete({
      system: REPORT_SYSTEM,
      user: `Mission goal: ${goal}\n\nSOURCES (purchased data):\n\n${sourcesBlock}\n\nWrite the report.`,
      schema: REPORT_SCHEMA,
      schemaName: "mission_report",
    });
    return mapReport(
      raw,
      uniqueSources.map((s) => s.capabilityId),
    );
  }
}
