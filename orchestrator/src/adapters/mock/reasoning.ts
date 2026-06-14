/**
 * MOCK ReasoningPort — stands in for Venice, and the fund-free demo's brain.
 *
 * Returns a deterministic, demo-friendly org GRAPH (not a flat roster) plus
 * per-agent action lists. The graph exercises the whole pivot end to end without
 * an LLM or live funds:
 *   - a real DEPENDENCY edge   (Synthesis Writer consumes the Lead Analyst's output),
 *   - data-driven GROWTH       (the Lead Analyst spawns Segment Specialists),
 *   - a review GATE            (the Compliance Gate fires the Budget Risk Analyst
 *                               once it breaches its delegated budget caveat).
 *
 * Budgets are computed as fractions of the input so the plan scales with whatever
 * budget the mission was granted. NO Venice call happens here. The reasoning is
 * canned, but the capability `endpoint` it emits is REAL: it resolves to the
 * running x402 Venice gateway via {@link veniceEndpoint}, so even the
 * deterministic demo path drives a genuine 402 → pay → settle round-trip — and it
 * exercises two gateway endpoints (the Lead web-searches; the Writer buys an
 * illustration), so the fund-free demo is multi-endpoint and illustrated.
 */

import type { Deliverable, DeliverableBlock } from "@authorityos/shared";
import type { OrgGraph } from "@authorityos/shared";
import type {
  AgentAction,
  ComposeDeliverableInput,
  PlanAgentActionsInput,
  PlanOrgInput,
  ReasoningPort,
} from "../../ports/index.js";
import {
  defaultCapabilitiesBaseUrl,
  veniceEndpoint,
  venicePrice,
} from "../reasoning/core.js";

/** Percentage of a bigint-string amount, floored. */
function pct(amount: string, percent: bigint): string {
  return ((BigInt(amount) * percent) / 100n).toString();
}

export class MockReasoningAdapter implements ReasoningPort {
  /** Real x402 seller base URL handed into the capability endpoints we emit. */
  constructor(
    private readonly capabilitiesBaseUrl: string = defaultCapabilitiesBaseUrl(),
  ) {}

  async planOrg({ goal, budget }: PlanOrgInput): Promise<OrgGraph> {
    return {
      summary:
        `[MOCK] Org graph for "${goal}": a Lead Analyst maps the landscape and ` +
        `spawns Segment Specialists for what it discovers; a Synthesis Writer ` +
        `drafts the brief FROM the Lead's findings; a Budget Risk Analyst is ` +
        `watched by a Compliance Gate that fires it if it breaches its budget caveat.`,
      managerBudget: budget, // the Manager holds the full mission cap; nodes sub-divide it
      nodes: [
        {
          id: "lead",
          role: "Lead Analyst",
          objective:
            "Map the market landscape for the goal and identify the segments worth a deep dive.",
          budget: pct(budget, 30n),
          dependsOn: [],
          capabilities: ["web-search", "reasoning"],
          // Data-driven growth: after it buys, it spawns up to 2 specialists.
          spawnOnDiscovery: {
            childRole: "Segment Specialist",
            perItemBudget: pct(budget, 10n),
            maxChildren: 2,
          },
        },
        {
          id: "synth",
          role: "Synthesis Writer",
          objective: "Draft the launch brief from the Lead Analyst's findings, with a cover illustration.",
          budget: pct(budget, 20n),
          dependsOn: ["lead"], // the real dependency edge — consumes the Lead's output
          capabilities: ["reasoning", "image"],
        },
        {
          id: "risk",
          role: "Budget Risk Analyst",
          objective:
            "Stress-test the budget — deliberately probes a purchase beyond its delegated cap.",
          budget: pct(budget, 15n),
          dependsOn: [],
          capabilities: ["reasoning"],
        },
        {
          id: "gate",
          role: "Compliance Gate",
          objective:
            "Review the Budget Risk Analyst and fire it if it breaches its delegated budget.",
          budget: pct(budget, 5n),
          dependsOn: ["risk"], // reviews the Risk Analyst's output
          capabilities: [],
          gate: true,
        },
      ],
    };
  }

  async planAgentActions({
    agentRole,
    budget,
    missionGoal,
    dependencies,
    peers,
  }: PlanAgentActionsInput): Promise<AgentAction[]> {
    const goal = missionGoal ?? "the mission";

    // The Lead Analyst drives the interesting path: it buys a Venice web search
    // via x402 (the engine then spawns Segment Specialists from what it found —
    // the mock web-search payload carries a 2-item citation set → 2 specialists).
    if (agentRole === "Lead Analyst") {
      return [
        {
          type: "buy-capability",
          name: "Venice web search — market landscape",
          endpoint: veniceEndpoint(
            this.capabilitiesBaseUrl,
            "web-search",
            `Map the competitive and market landscape for: ${goal}. List the key segments.`,
          ),
          price: venicePrice("web-search"),
        },
        {
          type: "report-done",
          summary: "[MOCK] Landscape mapped; segments identified for deep dives.",
        },
      ];
    }

    // The Budget Risk Analyst deliberately probes BEYOND its delegated cap — the
    // budget-cap caveat blocks it (a `failed` capability), which the Compliance
    // Gate detects and fires it for (the rogue beat, made organic).
    if (agentRole === "Budget Risk Analyst") {
      return [
        {
          type: "buy-capability",
          name: "Venice reasoning — bulk risk probe",
          endpoint: veniceEndpoint(
            this.capabilitiesBaseUrl,
            "reasoning",
            `Stress-test the budget assumptions for: ${goal}.`,
          ),
          // 1 unit over its whole allocation — only the cap can block this.
          price: (BigInt(budget.allocated) + 1n).toString(),
        },
        { type: "report-done", summary: "[MOCK] Risk probe complete." },
      ];
    }

    // The Synthesis Writer builds on its dependencies — proof the DAG threads
    // upstream output downstream (it plans having SEEN the Lead's findings) — and
    // buys a Venice IMAGE for the artifact's cover (the second gateway endpoint).
    // It also forms a RUNTIME interdependency: it asks a Segment Specialist (an
    // agent that exists only because the Lead spawned it on discovery — in NO
    // plan) for the standout metric of its segment, paying it via x402. That
    // lateral edge is the institution wiring itself up dynamically, not just the
    // delegation hierarchy.
    if (agentRole === "Synthesis Writer") {
      const n = dependencies?.length ?? 0;
      const peer =
        peers?.find((p) => p.role.startsWith("Segment Specialist"))?.role ??
        "Segment Specialist 1";
      return [
        {
          type: "request-from-peer",
          peerRole: peer,
          ask: "Share the single standout metric for your segment so I can feature it in the launch brief.",
        },
        {
          type: "buy-capability",
          name: "Venice image — cover illustration",
          endpoint: veniceEndpoint(
            this.capabilitiesBaseUrl,
            "image",
            `A clean, modern cover illustration for a brief about: ${goal}.`,
          ),
          price: venicePrice("image"),
        },
        {
          type: "report-done",
          summary: `[MOCK] Brief drafted from ${n} upstream finding(s) + a peer's segment metric; cover illustration generated.`,
        },
      ];
    }

    // Spawned Segment Specialists + anyone else: do their work and report done
    // (terminates the spawn tree).
    return [{ type: "report-done", summary: `[MOCK] ${agentRole} complete.` }];
  }

  /**
   * Deterministic deliverable composition (no LLM): an `image` block for each
   * generated-image source (so a comic/illustrated goal renders panels) and a
   * `text` block for every other source, each citing exactly the capability it
   * was built from. Input deliverables (sub-agent / upstream work) are prepended
   * so the engine's composition + provenance flow is exercised end to end.
   */
  async composeDeliverable({
    goal,
    role,
    sources,
    inputs,
  }: ComposeDeliverableInput): Promise<Deliverable> {
    const fromInputs: DeliverableBlock[] = inputs.flatMap((i) => i.deliverable.blocks);
    const fromSources: DeliverableBlock[] = sources.map((s) =>
      isMockImageSource(s.data)
        ? {
            type: "image",
            caption: `[MOCK] ${s.name}`,
            capabilityId: s.capabilityId,
          }
        : {
            type: "text",
            heading: `[MOCK] Findings from ${s.name}`,
            body:
              `[MOCK] Analysis written from the "${s.name}" payload purchased by the ` +
              `${s.buyerRole} via x402.`,
            cites: [s.capabilityId],
          },
    );
    const blocks = [...fromInputs, ...fromSources];
    return {
      kind: "report",
      title: `[MOCK] ${role} deliverable: ${goal}`,
      summary: `[MOCK] Composed from ${sources.length} source(s) and ${inputs.length} input deliverable(s).`,
      // Always at least one block so the deliverable is renderable.
      blocks:
        blocks.length > 0
          ? blocks
          : [{ type: "text", heading: "[MOCK] No sources", body: "[MOCK] Nothing was purchased." }],
    };
  }
}

/** True when a purchased payload is a Venice generated image (mock heuristic). */
function isMockImageSource(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const d = data as { kind?: unknown; data?: { imageDataUrl?: unknown }; imageDataUrl?: unknown };
  return d.kind === "image" || !!d.imageDataUrl || !!d.data?.imageDataUrl;
}
