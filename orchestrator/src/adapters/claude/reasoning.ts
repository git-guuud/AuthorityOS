/**
 * REAL ReasoningPort — Claude (Anthropic) drives the Manager + agent planning.
 *
 * This is the genuine "operating system for organizational design": given a
 * (goal, budget) Claude designs the institution, and given a single agent's
 * subtask it decides that agent's next moves. Unlike the mock, the plan is
 * actually reasoned from the goal — nothing is hard-coded.
 *
 * Design notes:
 *  - Claude returns budget *shares* (fractions), never raw base-unit amounts.
 *    We compute the on-chain `TokenAmount` deterministically here (basis-point
 *    math on bigint), so budgets are exact and the model can't emit absurd
 *    integers. Mirrors the mock's `pct` and the Venice spike's `budgetShare`.
 *  - Output is constrained by a strict JSON schema (Anthropic structured
 *    outputs), then defensively validated and mapped to the port types — this
 *    is the Day-4 "strict JSON action schema → deterministic engine actions"
 *    requirement.
 *  - The network call is injected ({@link StructuredLLM}) so the mapping logic
 *    is unit-tested without hitting the API.
 *
 * NOTE: this is the brain only. It returns no TxReceipts and does no on-chain
 * work — the capability `endpoint` it emits stays `x402.mock/*` because the
 * payment/x402 side is still stubbed (Day 5). The reasoning itself is real.
 */

import type { TokenAmount } from "@authorityos/shared";
import type {
  AgentAction,
  OrgPlan,
  PlanAgentActionsInput,
  PlanOrgInput,
  ReasoningPort,
} from "../../ports/index.js";

/** Raised when Claude's (schema-constrained) output still fails validation. */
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

/** Stable mock x402 endpoint for a capability name (payment side still stubbed). */
function mockEndpoint(name: string): string {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "capability";
  return `https://x402.mock/${slug}`;
}

// ─── JSON schemas handed to the model (structured outputs) ────────────────────

const ORG_PLAN_SCHEMA = {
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

const AGENT_ACTIONS_SCHEMA = {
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
              name: { type: "string", description: "Capability to purchase via x402." },
              priceShare: {
                type: "number",
                description: "Fraction (0–1) of this agent's budget to spend on it.",
              },
            },
            required: ["type", "name", "priceShare"],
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
 * Map Claude's org plan onto {@link OrgPlan}. The Manager holds the full mission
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
 * Map Claude's action list onto {@link AgentAction}[]. Prices/sub-budgets are
 * computed from shares of this agent's allocated budget. Guarantees the list
 * terminates with exactly one report-done (so the engine's spawn queue drains).
 */
export function mapAgentActions(
  raw: unknown,
  budget: RawAgentBudget,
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
        out.push({
          type: "buy-capability",
          name: action.name,
          endpoint: mockEndpoint(action.name),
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

// ─── The injected LLM seam + default Anthropic implementation ─────────────────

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

/**
 * Default {@link StructuredLLM} backed by Anthropic. Uses structured outputs
 * (`output_config.format`) so the response is guaranteed to match the schema,
 * with one retry for transient blips. Reads `ANTHROPIC_API_KEY` from the env.
 */
export class AnthropicLLM implements StructuredLLM {
  constructor(
    private readonly model = process.env.ANTHROPIC_MODEL || "claude-opus-4-8",
  ) {}

  async complete(args: CompleteArgs): Promise<unknown> {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic(); // reads ANTHROPIC_API_KEY

    const params = {
      model: this.model,
      max_tokens: 2048,
      thinking: { type: "adaptive" },
      output_config: {
        effort: "medium",
        format: { type: "json_schema", name: args.schemaName, schema: args.schema },
      },
      system: args.system,
      messages: [{ role: "user", content: args.user }],
      // output_config's typing varies across SDK minors; cast locally.
    } as unknown as Parameters<typeof client.messages.create>[0];

    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await client.messages.create(params);
        const content = "content" in res ? res.content : [];
        const block = content.find((b) => b.type === "text");
        if (block && "text" in block && typeof block.text === "string") {
          return JSON.parse(block.text);
        }
        throw new ReasoningError("Claude returned no text content");
      } catch (err) {
        lastErr = err;
      }
    }
    throw new ReasoningError(
      `Claude reasoning failed after retry: ${String(lastErr)}`,
    );
  }
}

// ─── The adapter ──────────────────────────────────────────────────────────────

const ORG_SYSTEM =
  "You are the Manager Agent in AuthorityOS — an operating system for organizational design. " +
  "Given a goal and a budget, you DESIGN AN INSTITUTION rather than doing the work yourself: " +
  "decide which 1–3 specialist agents to create, what each is responsible for, and how to split " +
  "the budget among them (as fractions of the mission budget, summing to ≤ 1). Keep the org lean " +
  "and purposeful. Reply only via the provided schema.";

const ACTIONS_SYSTEM =
  "You are a specialist agent in AuthorityOS deciding your next moves for your subtask. " +
  "You may buy a capability via x402 (when you hit a gap real money/data would close), spawn a " +
  "sub-agent and redelegate part of your budget (when the subtask deserves its own specialist), or " +
  "report done. Prefer 0–2 actions, then report done. Spend/redelegate conservatively as fractions " +
  "of your own budget. Reply only via the provided schema.";

export class ClaudeReasoningAdapter implements ReasoningPort {
  constructor(private readonly llm: StructuredLLM = new AnthropicLLM()) {}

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
    return mapAgentActions(raw, budget);
  }
}
