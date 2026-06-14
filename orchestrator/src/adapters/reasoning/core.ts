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

import type {
  Deliverable,
  DeliverableBlock,
  OrgCapability,
  OrgGraph,
  OrgNode,
  TokenAmount,
} from "@authorityos/shared";
import type {
  AgentAction,
  ComposeDeliverableInput,
  PlanAgentActionsInput,
  PlanOrgInput,
  ReasoningPort,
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

// ─── Real seller endpoint resolution (x402 Venice gateway) ──────────────────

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

/** Public base path of the seller's Venice gateway (mirrors services/capabilities `GATEWAY_BASE`). */
const VENICE_GATEWAY_BASE = "/venice";

/** The Venice capabilities the brain may buy — the seller's three gateway routes. */
export const VENICE_CAPABILITY_KINDS: readonly OrgCapability[] = [
  "reasoning",
  "web-search",
  "image",
];

/**
 * Per-capability x402 price (token base units) for one Venice gateway call,
 * mirroring the seller's posted prices (services/capabilities `VENICE_CAPABILITIES`):
 * reasoning $0.05, web-search $0.08, image $0.10 — USDC (6dp) → 50000/80000/100000.
 *
 * The gateway is a METERED service: every call of a given kind costs the same
 * posted fee, so the brain neither negotiates nor guesses a price — it pays the
 * fee, bounded on-chain by its delegated budget cap. We carry this KNOWN fee on
 * each buy action so the buyer's price ceiling equals the real charge (a
 * model-guessed fraction could fall below it and wrongly reject a payable call)
 * and the engine accounts it exactly. Override per kind via
 * `VENICE_{REASONING,WEB_SEARCH,IMAGE}_PRICE` (base units) if the seller's prices
 * or the asset's decimals change.
 */
const VENICE_PRICE_DEFAULTS: Record<OrgCapability, TokenAmount> = {
  reasoning: "50000",
  "web-search": "80000",
  image: "100000",
};
const VENICE_PRICE_ENV: Record<OrgCapability, string> = {
  reasoning: "VENICE_REASONING_PRICE",
  "web-search": "VENICE_WEB_SEARCH_PRICE",
  image: "VENICE_IMAGE_PRICE",
};
export function venicePrice(kind: OrgCapability): TokenAmount {
  const override = process.env[VENICE_PRICE_ENV[kind]]?.trim();
  return override && /^\d+$/.test(override) ? override : VENICE_PRICE_DEFAULTS[kind];
}

/**
 * Resolve a (capability kind, prompt) onto the real x402 seller URL the buyer
 * will GET: `${baseUrl}/venice/<kind>?prompt=<encoded>`. The prompt rides in the
 * query string (the gateway reads `?prompt=`), and the x402 buyer GETs the URL
 * idempotently (once for the 402 challenge, once after the settle). The gateway
 * 400s on an empty prompt, so callers always pass a non-empty one.
 */
export function veniceEndpoint(
  baseUrl: string,
  kind: OrgCapability,
  prompt: string,
): string {
  const base = baseUrl.replace(/\/+$/, "");
  return `${base}${VENICE_GATEWAY_BASE}/${kind}?prompt=${encodeURIComponent(prompt)}`;
}

/**
 * Back-compat helper for callers that only need *a* real seller URL to point at
 * (the single-hop proof / rogue beat in index.ts). Defaults to the cheapest
 * gateway route (reasoning). The brain proper goes through {@link veniceEndpoint}
 * with a model-chosen capability + prompt.
 */
export function capabilityEndpoint(
  baseUrl: string,
  prompt = "Summarize the current state of autonomous AI agents in one paragraph.",
): string {
  return veniceEndpoint(baseUrl, "reasoning", prompt);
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
      description:
        "The specialist agents the Manager should create (1–4). They may form a PIPELINE: " +
        "use `dependsOn` to wire one specialist's output into another (a Writer that builds on a " +
        "Researcher, an Illustrator that builds on the Writer), not just a flat fan-out.",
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
          dependsOn: {
            type: "array",
            description:
              "The exact `role` strings of the OTHER specialists whose output this one must consume before " +
              "it can do its work (the data-dependency edges of the org). A downstream specialist is handed " +
              "each upstream's full deliverable as context, so depend ONLY on what it actually builds on. " +
              "Design a real pipeline when the goal benefits (e.g. an Illustrator `dependsOn` a Writer that " +
              "`dependsOn` a Researcher). Leave empty for a specialist that can start from the goal alone. " +
              "Never create a cycle.",
            items: { type: "string" },
          },
          capabilities: {
            type: "array",
            description:
              "Which Venice gateway capabilities this specialist may buy via x402 — grant only what its objective needs. " +
              "`web-search` = a CURRENT answer with cited web sources (REQUIRED for anything recent, time-sensitive, " +
              "or named after a specific event/company/product — news, prices, launches, 'latest', this year); " +
              "`reasoning` = a strong model answers from its OWN training knowledge, which has a cutoff and may be " +
              "out of date (use only for timeless analysis/synthesis, never for current facts); " +
              "`image` = generate an illustration. Grant `web-search` to any specialist that must establish what is " +
              "actually true right now. Omit to grant all three.",
            items: { type: "string", enum: [...VENICE_CAPABILITY_KINDS] },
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
                  'A short product label for this purchase, e.g. "Venice web search — privacy-wallet rivals". NOT the payment method; never "x402".',
              },
              capability: {
                type: "string",
                enum: [...VENICE_CAPABILITY_KINDS],
                description:
                  "Which Venice gateway capability to buy via x402 — pick the one that closes your gap: " +
                  "reasoning = a strong open model reasons over your prompt and returns a written answer; " +
                  "web-search = a current answer with cited web sources; " +
                  "image = generate an illustration from your prompt. " +
                  "Only choose a capability you are allowed (your instructions list them).",
              },
              prompt: {
                type: "string",
                description:
                  "Exactly what to send Venice: the question to reason over / web-search, or the scene to illustrate. " +
                  "Make it specific to your objective and the mission — it becomes a cited source (or a rendered image) in the final artifact.",
              },
            },
            required: ["type", "name", "capability", "prompt"],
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
              type: { type: "string", enum: ["request-from-peer"] },
              peerRole: {
                type: "string",
                description:
                  "The exact `role` of an existing PEER (from the 'Peers you can call on' list) to ask for help " +
                  "you can't produce alone. Only name a peer that is actually listed.",
              },
              ask: {
                type: "string",
                description:
                  "What to ask the peer to produce — specific to your objective and the mission. The peer re-engages, " +
                  "produces it, you pay it via x402 from your budget, and its work is folded into your deliverable.",
              },
            },
            required: ["type", "peerRole", "ask"],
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

/**
 * The deliverable a composing agent returns. Open-ended: the `blocks` array IS
 * the artifact's shape (a report = `text` blocks; a comic = `image` blocks).
 *
 * A block is a single FLAT object discriminated by `type` (NOT an `anyOf` union —
 * some Venice models reject `anyOf` in structured output, per the venice adapter
 * note). `mapDeliverable` enforces the per-type field rules + citation validity.
 */
export const DELIVERABLE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      description:
        "Free-form artifact label that fits the goal: 'report', 'comic', 'storyboard', 'campaign-brief', … (display only).",
    },
    title: {
      type: "string",
      description: "Artifact title — specific to the mission goal, not generic.",
    },
    summary: {
      type: "string",
      description:
        "One line: an executive summary (lead with key findings + figures) for an analytical goal, or a logline for a creative/visual one.",
    },
    blocks: {
      type: "array",
      description:
        "The artifact, in render order (2–8 blocks). For an analytical goal: `text` blocks grounded in concrete facts from the sources (omit any you cannot back — no boilerplate). For a creative/visual goal: ONE `image` block per generated image (a comic panel, in narrative order), each with a caption — never drop an available image.",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          type: {
            type: "string",
            enum: ["text", "image"],
            description: "`text` = prose/section/panel-caption; `image` = render a generated image.",
          },
          heading: {
            type: "string",
            description: "(text) optional section heading or panel label ('Panel 1', …).",
          },
          body: {
            type: "string",
            description:
              "(text) prose paragraphs (blank-line separated). Analytical: name entities + actual figures ($5.7B, 117.3%), no claim without support. Creative: narration. Required for a `text` block.",
          },
          caption: {
            type: "string",
            description: "(image) caption / panel narration shown beneath the image.",
          },
          capabilityId: {
            type: "string",
            description:
              "(image) REQUIRED — the capabilityId of a source whose kind is 'image'; that generated image is what renders here. Must be a real id from the provided sources.",
          },
          cites: {
            type: "array",
            description:
              "Capability ids whose data backs THIS block (real ids from the provided sources only) — not every source.",
            items: { type: "string" },
          },
        },
        required: ["type"],
      },
    },
  },
  required: ["kind", "title", "summary", "blocks"],
} as const;

// ─── Pure mappers: raw model JSON → port types (exported for tests) ───────────

interface RawSpecialist {
  role: string;
  objective: string;
  budgetShare: number;
  capabilities?: unknown;
  dependsOn?: unknown;
}

/**
 * Normalize the Manager's granted capabilities for one specialist: keep only the
 * three real gateway kinds, dedup, and — when the Manager grants none — fall back
 * to ALL three (never reasoning-only, which would strand a current-events agent
 * on stale training knowledge). The agent still picks the one that fits per buy.
 */
function resolveGrantedCapabilities(raw: unknown): OrgCapability[] {
  if (!Array.isArray(raw)) return [...VENICE_CAPABILITY_KINDS];
  const granted = raw.filter(
    (c): c is OrgCapability => VENICE_CAPABILITY_KINDS.includes(c as OrgCapability),
  );
  const deduped = [...new Set(granted)];
  return deduped.length > 0 ? deduped : [...VENICE_CAPABILITY_KINDS];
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
 * Resolve a specialist's `dependsOn` role-refs (the only handle the Manager
 * designs edges with) to the stable node ids the engine's DAG executor needs.
 * Each ref is matched to a node by its role slug; self-refs, refs to roles that
 * don't exist, and duplicates are dropped, leaving a clean set of resolved edge
 * ids. (A real cycle among resolved edges is intentionally left for
 * validateOrgGraph to catch and fall back on — not silently broken here.)
 */
function resolveDependsOn(
  refs: unknown,
  selfId: string,
  roleToId: Map<string, string>,
): string[] {
  if (!Array.isArray(refs)) return [];
  const resolved: string[] = [];
  for (const ref of refs) {
    if (typeof ref !== "string") continue;
    const id = roleToId.get(slugify(ref, ""));
    if (!id || id === selfId) continue; // unresolved or self → drop
    resolved.push(id);
  }
  return [...new Set(resolved)];
}

/**
 * Map an LLM's org plan onto an {@link OrgGraph}. The Manager holds the full
 * mission budget (it sub-allocates below). Specialist budgets are computed from
 * their shares; if shares sum to > 1 they're normalized so the Manager never
 * sub-delegates more authority than it holds.
 *
 * The Manager designs the data flow too: each specialist's `dependsOn` lists the
 * ROLES whose output it builds on, which {@link resolveDependsOn} maps onto the
 * node ids the engine's topological executor threads (so a live comic goal can
 * form a Researcher→Writer→Illustrator pipeline, not just a flat fan-out). The
 * engine still validates the resulting graph (acyclic, refs resolve, budgets ≤
 * cap) and falls back to a deterministic plan if it's unexecutable.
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
    return {
      role: s.role,
      objective: s.objective,
      share: clampShare(s.budgetShare),
      capabilities: resolveGrantedCapabilities(s.capabilities),
      dependsOnRefs: s.dependsOn,
    };
  });

  // Normalize so the specialists never collectively exceed the manager's cap.
  const total = clamped.reduce((sum, s) => sum + s.share, 0);
  const scale = total > 1 ? 1 / total : 1;

  // First pass: assign every node a unique id and record role→id, so that
  // `dependsOn` role-refs can resolve to ANY specialist (including forward refs
  // to ones declared later). A role's first occurrence wins the slug (a ref to a
  // duplicated role is ambiguous; the first is the sensible target).
  const usedIds = new Set<string>();
  const roleToId = new Map<string, string>();
  const withIds = clamped.map((s, i) => {
    let id = slugify(s.role, `node-${i}`);
    while (usedIds.has(id)) id = `${id}-${i}`; // keep ids unique (edges need them)
    usedIds.add(id);
    const roleSlug = slugify(s.role, `node-${i}`);
    if (!roleToId.has(roleSlug)) roleToId.set(roleSlug, id);
    return { ...s, id };
  });

  // Second pass: resolve each specialist's `dependsOn` role-refs to node ids.
  // The Manager designs edges by ROLE (the only handle it knows); we map them to
  // the stable ids the engine's DAG executor needs. Self-refs and refs to roles
  // that don't exist are dropped here (a graceful single-edge loss), so one bad
  // ref can't sink the whole reasoned org — genuine structural problems (a real
  // cycle, budgets over cap) are left to validateOrgGraph, which falls back.
  const nodes: OrgNode[] = withIds.map((s) => ({
    id: s.id,
    role: s.role,
    objective: s.objective,
    budget: applyShare(missionBudget, s.share * scale),
    dependsOn: resolveDependsOn(s.dependsOnRefs, s.id, roleToId),
    capabilities: s.capabilities,
  }));

  return { summary, managerBudget: missionBudget, nodes };
}

interface RawAgentBudget {
  allocated: TokenAmount;
}

/** Options for {@link mapAgentActions}: seller URL, the node's allowed
 * capabilities, and a fallback prompt for when the model omits one. */
export interface MapAgentActionsOptions {
  capabilitiesBaseUrl?: string;
  /**
   * The capabilities this node's OrgNode declared it may buy. A buy of a kind
   * outside this set is remapped to the first allowed kind; an empty set drops the
   * buy entirely. `undefined` (no set stated) allows any of the three.
   */
  allowedCapabilities?: OrgCapability[];
  /** Used when the model omits a prompt — the gateway 400s on an empty one. */
  fallbackPrompt?: string;
}

/** Pick a buyable capability kind, constrained to the node's allowed set. */
function resolveCapabilityKind(
  requested: OrgCapability,
  allowed: OrgCapability[] | undefined,
): OrgCapability | null {
  if (!allowed) return requested; // no restriction stated
  if (allowed.length === 0) return null; // node may buy nothing
  return allowed.includes(requested) ? requested : allowed[0]!;
}

/**
 * Map an LLM's action list onto {@link AgentAction}[]. A buy resolves to a real
 * x402 Venice-gateway URL ({@link veniceEndpoint}) for a capability the node is
 * allowed, priced at the gateway's flat per-call fee ({@link venicePrice});
 * sub-budgets are computed from shares of this agent's allocated budget.
 * Guarantees the list terminates with exactly one report-done (so the engine's
 * spawn queue drains).
 */
export function mapAgentActions(
  raw: unknown,
  budget: RawAgentBudget,
  opts: MapAgentActionsOptions = {},
): AgentAction[] {
  if (!raw || typeof raw !== "object") {
    throw new ReasoningError("agent actions: expected an object");
  }
  const list = (raw as { actions?: unknown }).actions;
  if (!Array.isArray(list)) {
    throw new ReasoningError("agent actions: `actions` must be an array");
  }
  const capabilitiesBaseUrl = opts.capabilitiesBaseUrl ?? defaultCapabilitiesBaseUrl();

  const out: AgentAction[] = [];
  for (const a of list) {
    if (!a || typeof a !== "object") continue;
    const action = a as Record<string, unknown>;
    switch (action.type) {
      case "buy-capability": {
        if (typeof action.name !== "string") {
          throw new ReasoningError("buy-capability: missing `name`");
        }
        // The model picks a Venice capability (+ a prompt); we resolve it to the
        // real gateway URL the x402 buyer will GET, constrained to what this node
        // is allowed. An unknown/disallowed kind is remapped (or the buy dropped).
        const requested = VENICE_CAPABILITY_KINDS.includes(
          action.capability as OrgCapability,
        )
          ? (action.capability as OrgCapability)
          : "reasoning";
        const kind = resolveCapabilityKind(requested, opts.allowedCapabilities);
        if (!kind) break; // this node may buy no capability — drop the action
        const prompt =
          (typeof action.prompt === "string" && action.prompt.trim().length > 0
            ? action.prompt.trim()
            : undefined) ??
          opts.fallbackPrompt ??
          action.name;
        // Flat metered fee per kind — NOT a model-chosen share (a fraction could
        // fall below the fee and wrongly reject a payable call). The agent's real
        // bound is its delegated budget cap, enforced on-chain and by the engine.
        out.push({
          type: "buy-capability",
          name: action.name,
          endpoint: veniceEndpoint(capabilitiesBaseUrl, kind, prompt),
          price: venicePrice(kind),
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
      case "request-from-peer": {
        // A runtime interdependency: ask a named peer for help. The engine
        // resolves `peerRole` against the live agents and skips cleanly if no
        // such peer exists, so a hallucinated role can't break the run.
        if (typeof action.peerRole !== "string" || action.peerRole.trim().length === 0) {
          break; // no peer named → drop the action
        }
        out.push({
          type: "request-from-peer",
          peerRole: action.peerRole,
          ask:
            typeof action.ask === "string" && action.ask.trim().length > 0
              ? action.ask
              : "Share what you found that's relevant to my objective.",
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

interface RawBlock {
  type?: unknown;
  heading?: unknown;
  body?: unknown;
  caption?: unknown;
  capabilityId?: unknown;
  cites?: unknown;
}
interface RawDeliverable {
  kind?: unknown;
  title?: unknown;
  summary?: unknown;
  blocks?: unknown;
}

/** Keep only the strings that name a real purchased capability (drop invented ids). */
function validCites(raw: unknown, known: Set<string>): string[] {
  const cited = Array.isArray(raw)
    ? raw.filter((id): id is string => typeof id === "string" && known.has(id))
    : [];
  return [...new Set(cited)];
}

/**
 * Map an LLM's composed deliverable onto a {@link Deliverable}. Every citation
 * (and an image block's `capabilityId`) is validated against the actual
 * purchased sources: an id the model invented (not among `knownCapabilityIds`)
 * is dropped, and an `image` block that doesn't cite a REAL image capability is
 * dropped entirely — so every rendered panel provably resolves to a purchase
 * (and its x402 settle tx). Text blocks need a non-empty body.
 *
 * `imageCapabilityIds` is the subset of sources whose kind is "image"; only
 * those can back an image block (you can't render a web-search answer).
 */
export function mapDeliverable(
  raw: unknown,
  knownCapabilityIds: string[],
  imageCapabilityIds: string[] = [],
): Deliverable {
  if (!raw || typeof raw !== "object") {
    throw new ReasoningError("deliverable: expected an object");
  }
  const { kind, title, summary, blocks } = raw as RawDeliverable;
  if (typeof title !== "string" || title.length === 0) {
    throw new ReasoningError("deliverable: missing `title`");
  }
  if (typeof summary !== "string" || summary.length === 0) {
    throw new ReasoningError("deliverable: missing `summary`");
  }
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new ReasoningError("deliverable: `blocks` must be a non-empty array");
  }
  const known = new Set(knownCapabilityIds);
  const images = new Set(imageCapabilityIds);

  const mapped: DeliverableBlock[] = [];
  for (const b of blocks as RawBlock[]) {
    if (!b || typeof b !== "object") continue;
    const cites = validCites(b.cites, known);
    if (b.type === "image") {
      // An image block is only renderable if it points at a real image capability.
      if (typeof b.capabilityId !== "string" || !images.has(b.capabilityId)) continue;
      mapped.push({
        type: "image",
        capabilityId: b.capabilityId,
        ...(typeof b.caption === "string" && b.caption.length > 0 ? { caption: b.caption } : {}),
        ...(cites.length > 0 ? { cites } : {}),
      });
    } else {
      // Default any non-image block to text; it needs a body to be worth rendering.
      if (typeof b.body !== "string" || b.body.trim().length === 0) continue;
      mapped.push({
        type: "text",
        body: b.body,
        ...(typeof b.heading === "string" && b.heading.length > 0 ? { heading: b.heading } : {}),
        ...(cites.length > 0 ? { cites } : {}),
      });
    }
  }
  if (mapped.length === 0) {
    throw new ReasoningError("deliverable: no renderable blocks after validation");
  }

  return {
    kind: typeof kind === "string" && kind.length > 0 ? kind : "report",
    title,
    summary,
    blocks: mapped,
  };
}

// ─── Source compaction for the report prompt ─────────────────────────────────
//
// Purchased payloads can be large: a Venice image capability returns a base64
// data URL (hundreds of KB); a web-search answer carries a long citation set;
// market-style payloads carry per-currency price maps and chart series. Injecting
// several verbatim blows past the model's context window (Venice: 131k tokens),
// and a base64 image is useless as a *text* source. We compact each payload to
// the fields a report actually cites — numbers/prose — while keeping it REAL (no
// fabricated data): bulky/binary fields are dropped, per-currency maps reduced to
// a few quote currencies, long arrays capped, and chart series downsampled. A
// hard total char budget is the final backstop so the prompt always fits.

/** Bulky / binary / non-citable fields stripped before a payload is fed to the
 * model (a base64 image, image blobs, descriptions, link sets, chart sparklines). */
const DROP_SOURCE_KEYS: ReadonlySet<string> = new Set([
  // Venice image data is a huge base64 data URL — never a text-report source (the
  // image is rendered separately from the retained full payload, not summarized).
  "imageDataUrl",
  "images",
  "b64_json",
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
 * Recursively shrink a purchased payload to the citable essentials. Pure and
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
  /**
   * Which model tier to run. The org design + report writing are the hard
   * reasoning ("strong"); per-agent action planning is light grunt work ("fast").
   * The transport maps tiers to concrete Venice model ids (a strong open model for
   * design, a cheaper/faster one for agents) — the multi-model Venice split. A
   * transport with a single pinned model ignores this. Default: "strong".
   */
  modelTier?: "strong" | "fast";
}

/** A JSON-schema-constrained completion that returns parsed JSON. */
export interface StructuredLLM {
  complete(args: CompleteArgs): Promise<unknown>;
}

// ─── The adapter (provider-agnostic; the LLM is injected) ─────────────────────

const ORG_SYSTEM =
  "You are the Manager Agent in AuthorityOS — an operating system for organizational design. " +
  "Given a goal and a budget, you DESIGN AN INSTITUTION rather than doing the work yourself: " +
  "decide which 1–4 specialist agents to create, what each is responsible for, how to split " +
  "the budget among them (as fractions of the mission budget, summing to ≤ 1), which Venice " +
  "gateway capabilities each may buy, and HOW THEIR WORK FLOWS — wire one specialist's output into " +
  "another with `dependsOn` (the exact upstream `role`) so the org is a real pipeline, not just a flat " +
  "fan-out. A downstream specialist is handed each upstream's full deliverable as context, so make it " +
  "`dependsOn` exactly what it builds on, and never form a cycle. " +
  "DESIGN THE ORG AROUND WHAT THE GOAL ACTUALLY ASKS FOR: " +
  "an analytical goal (research, analysis, a report or brief) typically wants a Researcher that GATHERS " +
  "data specific to the goal's subject and a Writer that `dependsOn` it to draft the brief; a creative or " +
  "VISUAL goal (a comic, illustration, storyboard, poster, infographic) wants the org to PRODUCE that " +
  "artifact — typically a Researcher granted `web-search` to establish the real facts it should depict, a " +
  "Writer granted `reasoning` that `dependsOn` the Researcher to turn those facts into a script / scene " +
  "breakdown, and an Illustrator granted `image` (and a generous budget share) that `dependsOn` the Writer " +
  "to generate the panels from the script. Make each specialist's objective CONCRETE and tied to the goal's " +
  "actual subject, so they produce something specific to the mission, not a generic overview. " +
  "CAPABILITY GRANTS MATTER: your own training knowledge has a cutoff and may be stale, so any specialist " +
  "whose objective depends on what is true RIGHT NOW — recent or time-sensitive facts, news, prices, a " +
  "specific company/product/event, anything the goal phrases as 'latest'/'current'/this year — MUST be " +
  "granted `web-search`, never left to `reasoning` alone; and any specialist that must produce images MUST " +
  "be granted `image`. Reason from internal knowledge only for timeless analysis. " +
  "Keep the org lean and purposeful. Reply only via the provided schema.";

const COMPOSE_SYSTEM =
  "You are an agent in AuthorityOS composing your deliverable. You are given your ROLE and objective, the " +
  "SOURCES you purchased (real data payloads, each with a capabilityId; a source with \"kind\":\"image\" is a " +
  "GENERATED IMAGE whose `prompt` field is the scene it depicts), and any INPUT DELIVERABLES handed to you " +
  "by upstream agents (a Writer builds on a Researcher's deliverable, the Manager assembles its specialists'). " +
  "Compose an artifact as an ordered list of BLOCKS, using ONLY this material. " +
  "MATCH THE ARTIFACT TO THE GOAL: " +
  "An ANALYTICAL goal (research, analysis, a report/brief) → `text` blocks. Be data-driven: name individual " +
  "entities and quote their ACTUAL figures (e.g. 'Chainlink (LINK) leads at a $5.7B market cap, +4.2% on the " +
  "day'); call out standouts over vague ranges; format figures for humans ($5.7B, 117.3%); no filler block " +
  "the sources can't back. " +
  "A CREATIVE/VISUAL goal (a comic, story, storyboard, illustrated piece) → one `image` block PER generated " +
  "image, in narrative order, each with a `caption` (and `capabilityId` set to that image source's id so it " +
  "renders). Optionally a short `text` intro. Ground captions in the researched facts (cite the relevant " +
  "web-search/reasoning sources in `cites`). NEVER drop an available image — the images ARE the artifact. " +
  "Every `image` block's `capabilityId` MUST be a real id of a \"kind\":\"image\" source; in `cites`, list " +
  "ONLY the sources actually used in THAT block (real ids) — never invent ids, never staple every source " +
  "onto every block. `kind` is a free-form label that fits the goal. Do not invent data. Reply only via the " +
  "provided schema.";

const ACTIONS_SYSTEM =
  "You are a specialist agent in AuthorityOS deciding your next moves for your subtask. Your options: " +
  "(1) buy-capability — purchase ONE capability from the institution's x402-gated Venice gateway to close " +
  "a gap: `reasoning` (a strong open model answers from its OWN training knowledge, which has a cutoff and " +
  "may be out of date — use only for timeless analysis), `web-search` (a CURRENT answer with cited web " +
  "sources — use this for any recent, time-sensitive, or event/company/product-specific fact; never assume " +
  "from memory whether something recent happened), or `image` (generate an illustration from your " +
  "prompt). Only buy a capability you are ALLOWED (your instructions list them); if web-search is allowed " +
  "and your objective touches current facts, prefer it over reasoning. Choose the `prompt` " +
  "carefully and make it SPECIFIC to the mission and your objective — it is exactly what Venice receives, " +
  "and what you buy becomes a cited source (or a rendered image) in the final artifact. x402 is merely HOW " +
  'you pay on-chain; the `name` is a short product label, never the payment rail and never "x402". ' +
  "(2) spawn-subagent — redelegate part of your budget when the subtask deserves its own specialist. " +
  "(3) request-from-peer — when you need something a PEER already at work is better placed to produce (and it " +
  "is listed under 'Peers you can call on'), ask THAT peer by its exact role: it re-engages to produce your " +
  "ask, you pay it a small fee via x402 from your budget, and its work is folded into your deliverable. Use this " +
  "for a genuine cross-agent dependency the plan didn't anticipate — not busywork. " +
  "(4) report-done. Prefer 0–2 actions, then report done — UNLESS your objective is to produce a SERIES of " +
  "images (e.g. comic panels or a storyboard): then buy `image` once PER panel, each a distinct, sequential " +
  "scene (name them 'Panel 1', 'Panel 2', …) that keeps the SAME characters and art style across panels for " +
  "visual continuity and depicts the researched facts — typically 3–5 panels — then report done. Each " +
  "gateway call costs a small flat fee drawn from your delegated budget; redelegate conservatively as a " +
  "fraction of that budget. Reply only via the provided schema.";

/**
 * A "today is" line for the prompts. The model's weights have a training cutoff;
 * stating the real current date is what lets it recognize that an event it has no
 * memory of may simply be more recent than its knowledge — and reach for
 * web-search instead of confidently asserting it never happened.
 */
function todayLine(): string {
  return `Today's date is ${new Date().toISOString().slice(0, 10)}. Your training knowledge predates this and may be stale.`;
}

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
      // Org design is the hard reasoning step — pin Venice's strongest model.
      modelTier: "strong",
      system: ORG_SYSTEM,
      user: `${todayLine()}\nMission goal: ${goal}\nMission budget (opaque units): ${budget}\nDesign the org.`,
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
    capabilities,
    dependencies,
    peers,
  }: PlanAgentActionsInput): Promise<AgentAction[]> {
    // Thread upstream dependencies' findings in as context — so a downstream
    // agent plans having SEEN what it depends on, not blind.
    const upstream =
      dependencies && dependencies.length > 0
        ? "\nUpstream deliverables you can build on:\n" +
          dependencies
            .map((d) => `- ${d.role} (${d.objective}): ${deliverableToText(d.deliverable)}`)
            .join("\n") +
          "\n"
        : "";
    // The peers this agent can call on at runtime (request-from-peer). Listing
    // them by role is what lets the brain name a valid one when it needs help.
    const peerBlock =
      peers && peers.length > 0
        ? "\nPeers you can call on (request-from-peer, by exact role):\n" +
          peers.map((p) => `- ${p.role}: ${p.summary}`).join("\n") +
          "\n"
        : "";
    // The capabilities this node is allowed to buy (its OrgNode.capabilities);
    // when unset, any of the three are fair game.
    const allowed =
      capabilities && capabilities.length > 0 ? capabilities : VENICE_CAPABILITY_KINDS;
    const raw = await this.llm.complete({
      // Per-agent action planning is light grunt work — use the fast model.
      modelTier: "fast",
      system: ACTIONS_SYSTEM,
      user:
        `${todayLine()}\n` +
        (missionGoal ? `Overall mission: ${missionGoal}\n` : "") +
        `You are the "${agentRole}".\nYour objective: ${objective}\n` +
        `Your delegated budget (opaque units): ${budget.allocated}\n` +
        `Venice capabilities you may buy: ${allowed.join(", ")}.\n` +
        upstream +
        peerBlock +
        "Decide your actions — buy the capability that directly answers your objective and the mission.",
      schema: AGENT_ACTIONS_SCHEMA,
      schemaName: "agent_actions",
    });
    return mapAgentActions(raw, budget, {
      capabilitiesBaseUrl: this.capabilitiesBaseUrl,
      allowedCapabilities: capabilities,
      // The gateway 400s on an empty prompt; default to the agent's objective.
      fallbackPrompt: missionGoal ? `${objective} — for mission: ${missionGoal}` : objective,
    });
  }

  async composeDeliverable({
    goal,
    role,
    objective,
    sources,
    inputs,
  }: ComposeDeliverableInput): Promise<Deliverable> {
    // The purchased payloads ARE the prompt: each source is injected (as JSON)
    // under its capabilityId so the model can only cite real purchases. Payloads
    // are compacted to their citable essentials first ({@link compactSourceData} —
    // it also strips a Venice image's base64 data URL, leaving its kind + scene
    // prompt so an image block can caption + cite it).
    //
    // Dedup by payload: the same data arrives several times under different
    // capabilityIds (re-buys, re-embedded work products). Feeding every copy
    // wastes the context budget and makes the model staple the same sources onto
    // every block. We keep the FIRST source for each distinct compacted payload;
    // the dropped duplicates are identical data, and their purchases still show
    // in the on-chain ledger.
    const uniqueSources: Array<{
      capabilityId: string;
      name: string;
      buyerRole: string;
      isImage: boolean;
      json: string;
    }> = [];
    const seen = new Set<string>();
    for (const s of sources) {
      const compact = compactSourceData(s.data);
      const json = JSON.stringify(compact, null, 2);
      if (seen.has(json)) continue;
      seen.add(json);
      uniqueSources.push({
        capabilityId: s.capabilityId,
        name: s.name,
        buyerRole: s.buyerRole,
        isImage: isImageSource(compact),
        json,
      });
    }

    // A shared char budget caps every (deduped) source so the whole prompt fits
    // the model's context window even with many sources.
    const perSourceCap = Math.max(
      2_000,
      Math.floor(MAX_TOTAL_SOURCE_CHARS / Math.max(1, uniqueSources.length)),
    );
    const sourcesBlock =
      uniqueSources.length > 0
        ? uniqueSources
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
            .join("\n\n")
        : "(none)";

    const inputsBlock =
      inputs.length > 0
        ? inputs
            .map(
              (i) =>
                `--- INPUT from ${i.fromRole} (${i.objective}) ---\n${deliverableToText(i.deliverable)}`,
            )
            .join("\n\n")
        : "(none)";

    const raw = await this.llm.complete({
      // The artifact's quality matters — compose it with the strong model.
      modelTier: "strong",
      system: COMPOSE_SYSTEM,
      user:
        `Mission goal: ${goal}\nYour role: ${role}\nYour objective: ${objective}\n\n` +
        `SOURCES (data you purchased):\n\n${sourcesBlock}\n\n` +
        `INPUT DELIVERABLES (from other agents):\n\n${inputsBlock}\n\n` +
        "Compose your deliverable.",
      schema: DELIVERABLE_SCHEMA,
      schemaName: "deliverable",
    });

    // Capability ids a composing agent may legitimately reference = its OWN
    // purchases PLUS those already validated inside the input deliverables (an
    // image panel the illustrator made, a source a researcher cited). Without the
    // latter the Manager's final compose would drop every child's panel, since it
    // didn't buy them itself — provenance was established upstream.
    const knownIds = new Set(uniqueSources.map((s) => s.capabilityId));
    const imageIds = new Set(uniqueSources.filter((s) => s.isImage).map((s) => s.capabilityId));
    for (const i of inputs) {
      for (const b of i.deliverable.blocks) {
        if (b.type === "image") {
          knownIds.add(b.capabilityId);
          imageIds.add(b.capabilityId);
        }
        for (const c of b.cites ?? []) knownIds.add(c);
      }
    }
    return mapDeliverable(raw, [...knownIds], [...imageIds]);
  }
}

/** True when a (compacted) source payload is a Venice generated image. */
function isImageSource(compact: unknown): boolean {
  return (
    !!compact &&
    typeof compact === "object" &&
    (compact as { kind?: unknown }).kind === "image"
  );
}

/** Flatten a deliverable to plain text for an upstream-context / input block. */
export function deliverableToText(d: Deliverable): string {
  const head = `${d.title} — ${d.summary}`;
  const body = d.blocks
    .map((b) =>
      b.type === "image"
        ? `[image${b.caption ? `: ${b.caption}` : ""}]`
        : `${b.heading ? `${b.heading}: ` : ""}${b.body}`,
    )
    .join("\n");
  return body ? `${head}\n${body}` : head;
}
