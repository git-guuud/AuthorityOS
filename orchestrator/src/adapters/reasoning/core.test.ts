import { describe, expect, it } from "vitest";
import type { Budget } from "@authorityos/shared";
import {
  ReasoningError,
  StructuredReasoningAdapter,
  compactSourceData,
  deliverableToText,
  mapAgentActions,
  mapDeliverable,
  mapOrgGraph,
  type CompleteArgs,
  type StructuredLLM,
} from "./core.js";
import { validateOrgGraph } from "../../engine/orgGraph.js";

const MISSION_BUDGET = "50000000"; // 50 USDC (6dp)

function budget(allocated: string, spent = "0"): Budget {
  return {
    allocated,
    spent,
    remaining: (BigInt(allocated) - BigInt(spent)).toString(),
  };
}

describe("mapOrgGraph", () => {
  it("maps specialists onto graph nodes; manager holds the full cap; budgets from shares", () => {
    const graph = mapOrgGraph(
      {
        summary: "Two specialists.",
        specialists: [
          { role: "Research Agent", objective: "gather data", budgetShare: 0.6 },
          { role: "Writer Agent", objective: "draft brief", budgetShare: 0.2 },
        ],
      },
      MISSION_BUDGET,
    );

    expect(graph.summary).toBe("Two specialists.");
    expect(graph.managerBudget).toBe(MISSION_BUDGET);
    expect(graph.nodes.map((n) => [n.role, n.budget])).toEqual([
      ["Research Agent", "30000000"], // 60%
      ["Writer Agent", "10000000"], //   20%
    ]);
    // Each specialist becomes a valid flat node: a stable slug id, no deps, and
    // — when the Manager grants no capabilities — ALL three (never reasoning-only,
    // which would strand a current-events agent on stale training knowledge).
    expect(graph.nodes.map((n) => n.id)).toEqual(["research-agent", "writer-agent"]);
    expect(graph.nodes.every((n) => n.dependsOn.length === 0)).toBe(true);
    expect(graph.nodes.every((n) => n.capabilities.length === 3)).toBe(true);
  });

  it("honors the Manager's per-specialist capability grants (filtered to real kinds)", () => {
    const graph = mapOrgGraph(
      {
        summary: "Granted capabilities.",
        specialists: [
          { role: "Researcher", objective: "current facts", budgetShare: 0.5, capabilities: ["web-search"] },
          // bogus kinds are dropped; valid ones kept + deduped
          { role: "Illustrator", objective: "draw it", budgetShare: 0.5, capabilities: ["image", "image", "bogus"] },
        ],
      },
      MISSION_BUDGET,
    );
    expect(graph.nodes.map((n) => n.capabilities)).toEqual([["web-search"], ["image"]]);
  });

  it("falls back to all three capabilities when the grant is empty or all-bogus", () => {
    const graph = mapOrgGraph(
      {
        summary: "Empty/bogus grants.",
        specialists: [
          { role: "Empty", objective: "x", budgetShare: 0.4, capabilities: [] },
          { role: "Bogus", objective: "y", budgetShare: 0.4, capabilities: ["nope", "x402"] },
        ],
      },
      MISSION_BUDGET,
    );
    for (const n of graph.nodes) {
      expect([...n.capabilities].sort()).toEqual(["image", "reasoning", "web-search"]);
    }
  });

  it("resolves `dependsOn` role-refs to node ids — a real pipeline, validatable", () => {
    // A comic goal: Researcher → Writer → Illustrator. The Manager wires the
    // edges by ROLE (incl. a forward ref: the Writer is declared before the
    // Illustrator it feeds), and we resolve them to the stable node ids.
    const graph = mapOrgGraph(
      {
        summary: "Comic pipeline.",
        specialists: [
          { role: "Researcher", objective: "establish the facts", budgetShare: 0.3, capabilities: ["web-search"] },
          {
            role: "Writer",
            objective: "turn facts into a script",
            budgetShare: 0.2,
            capabilities: ["reasoning"],
            dependsOn: ["Researcher"],
          },
          {
            role: "Illustrator",
            objective: "draw the panels from the script",
            budgetShare: 0.4,
            capabilities: ["image"],
            dependsOn: ["Writer"],
          },
        ],
      },
      MISSION_BUDGET,
    );

    expect(graph.nodes.map((n) => [n.id, n.dependsOn])).toEqual([
      ["researcher", []],
      ["writer", ["researcher"]],
      ["illustrator", ["writer"]],
    ]);
    // Real dependency edges that the engine's safety layer accepts as executable.
    expect(validateOrgGraph(graph, MISSION_BUDGET).ok).toBe(true);
  });

  it("drops self-refs and refs to roles that don't exist (one bad edge can't sink the org)", () => {
    const graph = mapOrgGraph(
      {
        summary: "Sloppy edges.",
        specialists: [
          { role: "Lead", objective: "x", budgetShare: 0.4, dependsOn: ["Lead", "Ghost"] },
          { role: "Writer", objective: "y", budgetShare: 0.4, dependsOn: ["Lead", "Lead", 42] },
        ],
      },
      MISSION_BUDGET,
    );
    // Self-ref ("Lead"→"Lead") and the unknown "Ghost" are dropped; the Writer's
    // duplicate + non-string refs collapse to a single resolved edge.
    expect(graph.nodes.map((n) => n.dependsOn)).toEqual([[], ["lead"]]);
    expect(validateOrgGraph(graph, MISSION_BUDGET).ok).toBe(true);
  });

  it("keeps node ids unique even when roles collide", () => {
    const graph = mapOrgGraph(
      {
        summary: "Same role twice.",
        specialists: [
          { role: "Analyst", objective: "a", budgetShare: 0.3 },
          { role: "Analyst", objective: "b", budgetShare: 0.3 },
        ],
      },
      MISSION_BUDGET,
    );
    const ids = graph.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length); // all unique — edges need that
  });

  it("normalizes shares that sum past 1 so the manager never over-delegates", () => {
    const graph = mapOrgGraph(
      {
        summary: "Greedy shares.",
        specialists: [
          { role: "A", objective: "x", budgetShare: 0.8 },
          { role: "B", objective: "y", budgetShare: 0.8 }, // total 1.6 → scale 0.625
        ],
      },
      MISSION_BUDGET,
    );

    const total = graph.nodes.reduce((s, x) => s + BigInt(x.budget), 0n);
    expect(total).toBeLessThanOrEqual(BigInt(MISSION_BUDGET));
    // Each gets 0.8/1.6 = 50% → 25_000_000.
    expect(graph.nodes.map((n) => n.budget)).toEqual(["25000000", "25000000"]);
  });

  it("clamps out-of-range and non-numeric shares to [0, 1]", () => {
    const graph = mapOrgGraph(
      {
        summary: "Weird shares.",
        specialists: [
          { role: "Neg", objective: "x", budgetShare: -0.5 }, // → 0
          { role: "Huge", objective: "y", budgetShare: 5 }, //    → 1
        ],
      },
      MISSION_BUDGET,
    );
    // total clamped = 0 + 1 = 1, no normalization.
    expect(graph.nodes.map((n) => n.budget)).toEqual(["0", "50000000"]);
  });

  it("rejects malformed plans", () => {
    expect(() => mapOrgGraph(null, MISSION_BUDGET)).toThrow(ReasoningError);
    expect(() => mapOrgGraph({ specialists: [] }, MISSION_BUDGET)).toThrow(/summary/);
    expect(() =>
      mapOrgGraph({ summary: "ok", specialists: [] }, MISSION_BUDGET),
    ).toThrow(/non-empty/);
    expect(() =>
      mapOrgGraph(
        { summary: "ok", specialists: [{ role: "A", budgetShare: 0.5 }] },
        MISSION_BUDGET,
      ),
    ).toThrow(/role\/objective/);
  });
});

describe("mapAgentActions", () => {
  const agentBudget = budget("20000000"); // 20 USDC
  const SELLER = "http://seller.test"; // injected so endpoints are deterministic

  it("resolves a buy to the Venice gateway URL + the per-capability price; sub-budget from shares", () => {
    const actions = mapAgentActions(
      {
        actions: [
          {
            type: "buy-capability",
            name: "Web search",
            capability: "web-search",
            prompt: "Map the privacy-wallet market",
          },
          {
            type: "spawn-subagent",
            role: "Trend Specialist",
            objective: "deep dive",
            budgetShare: 0.3,
          },
          { type: "report-done", summary: "done" },
        ],
      },
      agentBudget,
      { capabilitiesBaseUrl: SELLER },
    );

    expect(actions).toEqual([
      {
        type: "buy-capability",
        name: "Web search",
        // A real gateway route — what the x402 buyer will GET; prompt URL-encoded.
        endpoint: "http://seller.test/venice/web-search?prompt=Map%20the%20privacy-wallet%20market",
        // The gateway's flat per-call fee for web-search ($0.08 USDC = 80000), not a share.
        price: "80000",
      },
      {
        type: "spawn-subagent",
        role: "Trend Specialist",
        objective: "deep dive",
        budget: "6000000", // 30% of 20 USDC
      },
      { type: "report-done", summary: "done" },
    ]);
  });

  it("prices each capability at the gateway's posted fee", () => {
    const price = (capability: string) =>
      (
        mapAgentActions(
          { actions: [{ type: "buy-capability", name: "X", capability, prompt: "p" }] },
          agentBudget,
          { capabilitiesBaseUrl: SELLER },
        )[0] as { price: string }
      ).price;
    expect(price("reasoning")).toBe("50000");
    expect(price("web-search")).toBe("80000");
    expect(price("image")).toBe("100000");
  });

  it("constrains the chosen capability to the node's allowed set (remaps a disallowed kind)", () => {
    const actions = mapAgentActions(
      // The model asked for image, but this node may only web-search / reason.
      { actions: [{ type: "buy-capability", name: "X", capability: "image", prompt: "p" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER, allowedCapabilities: ["web-search", "reasoning"] },
    );
    expect(actions[0]).toMatchObject({
      type: "buy-capability",
      endpoint: "http://seller.test/venice/web-search?prompt=p", // remapped to the first allowed
      price: "80000",
    });
  });

  it("keeps an allowed capability as the buyer chose it", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "X", capability: "reasoning", prompt: "p" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER, allowedCapabilities: ["web-search", "reasoning"] },
    );
    expect(actions[0]).toMatchObject({
      endpoint: "http://seller.test/venice/reasoning?prompt=p",
      price: "50000",
    });
  });

  it("keeps every image buy before report-done (multipanel comic: one buy per panel)", () => {
    const panel = (n: number) => ({
      type: "buy-capability",
      name: `Panel ${n}`,
      capability: "image",
      prompt: `comic panel ${n}: SpaceX rocket, scene ${n}`,
    });
    const actions = mapAgentActions(
      { actions: [panel(1), panel(2), panel(3), panel(4), { type: "report-done", summary: "comic drawn" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER, allowedCapabilities: ["image"] },
    );
    const buys = actions.filter((a) => a.type === "buy-capability");
    expect(buys).toHaveLength(4); // no hard cap — all four panels survive
    expect(buys.every((b) => b.type === "buy-capability" && b.endpoint.includes("/venice/image"))).toBe(true);
    expect(actions.at(-1)).toEqual({ type: "report-done", summary: "comic drawn" });
  });

  it("drops a buy when the node may buy no capability (empty allowed set)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          { type: "buy-capability", name: "X", capability: "reasoning", prompt: "p" },
          { type: "report-done", summary: "done" },
        ],
      },
      agentBudget,
      { capabilitiesBaseUrl: SELLER, allowedCapabilities: [] },
    );
    expect(actions).toEqual([{ type: "report-done", summary: "done" }]);
  });

  it("defaults an unknown/missing capability to reasoning", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "X", capability: "totally-bogus", prompt: "p" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER },
    );
    expect(actions[0]).toMatchObject({
      endpoint: "http://seller.test/venice/reasoning?prompt=p",
      price: "50000",
    });
  });

  it("falls back to the provided prompt when the model omits one (the gateway 400s on empty)", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "X", capability: "reasoning" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER, fallbackPrompt: "the objective" },
    );
    expect(actions[0]).toMatchObject({
      endpoint: "http://seller.test/venice/reasoning?prompt=the%20objective",
    });
  });

  it("falls back to the action name when there is neither a prompt nor a fallback", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "My label", capability: "reasoning" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER },
    );
    expect(actions[0]).toMatchObject({
      endpoint: "http://seller.test/venice/reasoning?prompt=My%20label",
    });
  });

  it("appends a report-done when the model omits one", () => {
    const actions = mapAgentActions(
      { actions: [{ type: "buy-capability", name: "X", capability: "reasoning", prompt: "p" }] },
      agentBudget,
      { capabilitiesBaseUrl: SELLER },
    );
    expect(actions.at(-1)).toEqual({ type: "report-done", summary: "Done." });
  });

  it("truncates anything after the first report-done (clean termination)", () => {
    const actions = mapAgentActions(
      {
        actions: [
          { type: "report-done", summary: "first" },
          { type: "spawn-subagent", role: "Ghost", objective: "never", budgetShare: 0.9 },
        ],
      },
      agentBudget,
    );
    expect(actions).toEqual([{ type: "report-done", summary: "first" }]);
  });

  it("rejects malformed action payloads", () => {
    expect(() => mapAgentActions({}, agentBudget)).toThrow(/actions/);
    expect(() =>
      mapAgentActions(
        { actions: [{ type: "buy-capability", capability: "reasoning" }] },
        agentBudget,
      ),
    ).toThrow(/name/);
    expect(() =>
      mapAgentActions(
        { actions: [{ type: "spawn-subagent", role: "A", budgetShare: 0.1 }] },
        agentBudget,
      ),
    ).toThrow(/role\/objective/);
  });
});

describe("mapDeliverable", () => {
  const RAW = {
    kind: "report",
    title: "NFT Gaming Market 2026",
    summary: "Key findings.",
    blocks: [
      {
        type: "text",
        heading: "Market trends",
        body: "BTC at $62k.\n\nMomentum is positive.",
        cites: ["cap_1", "cap_1", "cap_ghost"],
      },
    ],
  };

  it("maps a valid deliverable and dedupes citations", () => {
    const d = mapDeliverable(RAW, ["cap_1", "cap_2"]);
    expect(d.kind).toBe("report");
    expect(d.title).toBe("NFT Gaming Market 2026");
    expect(d.blocks).toHaveLength(1);
    expect(d.blocks[0]).toMatchObject({ type: "text", heading: "Market trends" });
    // Duplicate citation collapsed; only known capability ids survive.
    expect(d.blocks[0]!.cites).toEqual(["cap_1"]);
  });

  it("drops invented citations — only ids of real purchases survive", () => {
    const d = mapDeliverable(RAW, ["cap_2"]); // cap_1 was never purchased
    expect(d.blocks[0]!.cites).toBeUndefined(); // no valid cites → omitted
  });

  it("keeps an image block only when it cites a REAL image capability", () => {
    const raw = {
      title: "SpaceX IPO — a comic",
      summary: "Three panels.",
      blocks: [
        { type: "image", caption: "Panel 1", capabilityId: "img_1" },
        { type: "image", caption: "Panel 2", capabilityId: "not_an_image" }, // text-only source → drop
        { type: "image", caption: "Panel 3", capabilityId: "ghost" }, // unknown → drop
      ],
    };
    const d = mapDeliverable(raw, ["img_1", "not_an_image"], ["img_1"]);
    expect(d.blocks).toHaveLength(1);
    expect(d.blocks[0]).toEqual({ type: "image", capabilityId: "img_1", caption: "Panel 1" });
  });

  it("defaults kind to 'report' and drops empty text blocks", () => {
    const d = mapDeliverable(
      { title: "t", summary: "s", blocks: [{ type: "text", body: "real" }, { type: "text", body: "  " }] },
      [],
    );
    expect(d.kind).toBe("report");
    expect(d.blocks).toEqual([{ type: "text", body: "real" }]);
  });

  it("rejects malformed deliverables", () => {
    expect(() => mapDeliverable(null, [])).toThrow(ReasoningError);
    expect(() => mapDeliverable({ summary: "s", blocks: [] }, [])).toThrow(/title/);
    expect(() => mapDeliverable({ title: "t", blocks: [{}] }, [])).toThrow(/summary/);
    expect(() => mapDeliverable({ title: "t", summary: "s", blocks: [] }, [])).toThrow(/non-empty/);
    // All blocks invalid (image with no real id, text with no body) → no renderable blocks.
    expect(() =>
      mapDeliverable({ title: "t", summary: "s", blocks: [{ type: "image", capabilityId: "x" }] }, []),
    ).toThrow(/no renderable blocks/);
  });
});

describe("compactSourceData (fit purchased payloads into the model's context)", () => {
  it("drops a Venice image's base64 but keeps kind + scene prompt (so the Manager can caption the panel)", () => {
    const out = compactSourceData({
      provider: "Venice",
      kind: "image",
      prompt: "comic panel 1: a SpaceX rocket on the launch pad at dawn",
      data: { imageDataUrl: "data:image/png;base64,".concat("A".repeat(50_000)), format: "png" },
    }) as { kind?: unknown; prompt?: unknown; data: Record<string, unknown> };
    expect(out.data).not.toHaveProperty("imageDataUrl");
    expect(out.data).toHaveProperty("format", "png");
    // The base64 is gone, but the Manager still sees this is an image panel and what it depicts.
    expect(out.kind).toBe("image");
    expect(out.prompt).toBe("comic panel 1: a SpaceX rocket on the launch pad at dawn");
    expect(JSON.stringify(out).length).toBeLessThan(1_000);
  });

  it("drops bulky non-numeric fields a market report never cites", () => {
    const out = compactSourceData({
      id: "bitcoin",
      market_data: { current_price: { usd: 62572 } },
      description: { en: "x".repeat(5000) },
      image: { thumb: "http://…", large: "http://…" },
      tickers: [{ market: "binance" }],
      links: { homepage: ["http://…"] },
    }) as Record<string, unknown>;
    expect(out).toHaveProperty("id", "bitcoin");
    expect(out).toHaveProperty("market_data");
    expect(out).not.toHaveProperty("description");
    expect(out).not.toHaveProperty("image");
    expect(out).not.toHaveProperty("tickers");
    expect(out).not.toHaveProperty("links");
  });

  it("reduces per-currency number maps to a few quote currencies", () => {
    const priced = {
      usd: 62572,
      eur: 57000,
      btc: 1,
      eth: 18.2,
      jpy: 9_000_000,
      gbp: 49000,
      sats: 1e8,
    };
    const out = compactSourceData({ current_price: priced }) as {
      current_price: Record<string, unknown>;
    };
    expect(Object.keys(out.current_price).sort()).toEqual(["btc", "eth", "usd"]);
  });

  it("downsamples a [timestamp, value] chart series", () => {
    const prices = Array.from({ length: 720 }, (_, i) => [i, i * 10]);
    const out = compactSourceData({ prices }) as { prices: unknown[] };
    expect(out.prices.length).toBe(24);
    // endpoints preserved (first + last real points kept)
    expect(out.prices[0]).toEqual([0, 0]);
    expect(out.prices.at(-1)).toEqual([719, 7190]);
  });

  it("caps long arrays and marks the omission", () => {
    const coins = Array.from({ length: 100 }, (_, i) => ({ id: `c${i}` }));
    const out = compactSourceData(coins) as unknown[];
    expect(out.length).toBe(26); // 25 kept + 1 omission marker
    expect(out.at(-1)).toBe("…(+75 more omitted)");
  });
});

describe("StructuredReasoningAdapter (fake LLM — no network)", () => {
  /** Canned StructuredLLM that returns per-schema fixtures and records calls. */
  function fakeLLM(bySchema: Record<string, unknown>): {
    llm: StructuredLLM;
    calls: CompleteArgs[];
  } {
    const calls: CompleteArgs[] = [];
    const llm: StructuredLLM = {
      complete: (args) => {
        calls.push(args);
        return Promise.resolve(bySchema[args.schemaName]);
      },
    };
    return { llm, calls };
  }

  it("planOrg maps the model's reasoned plan onto the port type", async () => {
    const { llm, calls } = fakeLLM({
      org_plan: {
        summary: "Research + write.",
        specialists: [{ role: "Research Agent", objective: "gather", budgetShare: 0.6 }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    const graph = await adapter.planOrg({ goal: "Launch brief", budget: MISSION_BUDGET });

    expect(graph.managerBudget).toBe(MISSION_BUDGET);
    expect(graph.nodes[0]).toEqual({
      id: "research-agent",
      role: "Research Agent",
      objective: "gather",
      budget: "30000000",
      dependsOn: [],
      // The Manager granted nothing here → all three (web-search included).
      capabilities: ["reasoning", "web-search", "image"],
    });
    // The goal + budget are actually handed to the LLM (reasoning is real), and
    // the prompt states the current date so the model can spot stale knowledge.
    expect(calls[0]!.schemaName).toBe("org_plan");
    expect(calls[0]!.user).toContain("Launch brief");
    expect(calls[0]!.user).toContain(MISSION_BUDGET);
    expect(calls[0]!.user).toMatch(/Today's date is \d{4}-\d{2}-\d{2}/);
  });

  it("planAgentActions threads upstream dependency findings into the prompt", async () => {
    const { llm, calls } = fakeLLM({
      agent_actions: { actions: [{ type: "report-done", summary: "ok" }] },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    await adapter.planAgentActions({
      agentRole: "Synthesis Writer",
      objective: "draft the brief",
      budget: budget("20000000"),
      dependencies: [
        {
          role: "Lead Analyst",
          objective: "map the landscape",
          deliverable: {
            kind: "report",
            title: "Landscape",
            summary: "Gaming tokens lead on 7d momentum.",
            blocks: [{ type: "text", heading: "Momentum", body: "Gaming tokens lead on 7d momentum." }],
          },
        },
      ],
    });

    const prompt = calls[0]!.user;
    // The downstream agent plans having SEEN its dependency's full deliverable.
    expect(prompt).toContain("Upstream deliverables you can build on");
    expect(prompt).toContain("Lead Analyst");
    expect(prompt).toContain("Gaming tokens lead on 7d momentum.");
  });

  it("planAgentActions maps the model's action list onto the port type", async () => {
    const { llm } = fakeLLM({
      agent_actions: {
        actions: [
          {
            type: "buy-capability",
            name: "Trend search",
            capability: "web-search",
            prompt: "What crypto sectors are trending in 2026?",
          },
          { type: "report-done", summary: "ok" },
        ],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm, {
      capabilitiesBaseUrl: "http://seller.test",
    });

    const actions = await adapter.planAgentActions({
      agentRole: "Research Agent",
      objective: "find trends",
      budget: budget("20000000"),
      capabilities: ["web-search", "reasoning"],
    });

    expect(actions).toEqual([
      {
        type: "buy-capability",
        name: "Trend search",
        // Resolved to the chosen capability's real x402 gateway route (prompt encoded).
        endpoint:
          "http://seller.test/venice/web-search?prompt=What%20crypto%20sectors%20are%20trending%20in%202026%3F",
        price: "80000", // the gateway's flat web-search fee
      },
      { type: "report-done", summary: "ok" },
    ]);
  });

  it("hands the overall mission goal to the agent so it buys mission-specific data", async () => {
    const { llm, calls } = fakeLLM({
      agent_actions: { actions: [{ type: "report-done", summary: "ok" }] },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    await adapter.planAgentActions({
      agentRole: "AI Crypto Market Analyst",
      objective: "analyze AI tokens",
      budget: budget("20000000"),
      missionGoal: "Research the 2026 AI x crypto market and draft a launch brief",
    });

    const prompt = calls[0]!.user;
    expect(prompt).toContain("Research the 2026 AI x crypto market");
    expect(prompt).toContain("AI Crypto Market Analyst");
    // It lists the Venice capabilities the agent may buy.
    expect(prompt).toMatch(/Venice capabilities you may buy/i);
  });

  it("propagates a ReasoningError when the model output is malformed", async () => {
    const { llm } = fakeLLM({ org_plan: { specialists: [] } });
    const adapter = new StructuredReasoningAdapter(llm);
    await expect(
      adapter.planOrg({ goal: "x", budget: MISSION_BUDGET }),
    ).rejects.toThrow(ReasoningError);
  });

  it("composeDeliverable injects the purchased payloads as cited sources", async () => {
    const { llm, calls } = fakeLLM({
      deliverable: {
        kind: "report",
        title: "Findings",
        summary: "From real data.",
        blocks: [
          { type: "text", heading: "Trends", body: "BTC momentum is up.", cites: ["cap_7", "cap_invented"] },
        ],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    const d = await adapter.composeDeliverable({
      goal: "Research the NFT gaming market",
      role: "Manager",
      objective: "Compose the report",
      sources: [
        {
          capabilityId: "cap_7",
          name: "Venice web search — market data",
          buyerRole: "Research Agent",
          data: { assets: [{ symbol: "BTC", priceUsd: 62572 }] },
        },
      ],
      inputs: [],
    });

    // The actual purchased payload — not a description of it — is in the prompt,
    // keyed by the capabilityId the model must cite.
    const call = calls[0]!;
    expect(call.schemaName).toBe("deliverable");
    expect(call.user).toContain("Research the NFT gaming market");
    expect(call.user).toContain("capabilityId=cap_7");
    expect(call.user).toContain('"priceUsd": 62572');
    expect(call.user).toContain('purchasedBy="Research Agent"');

    // Citations validated against the real sources (invented id dropped).
    expect(d.title).toBe("Findings");
    expect(d.blocks[0]!.cites).toEqual(["cap_7"]);
  });

  it("threads INPUT deliverables (from other agents) into the prompt", async () => {
    const { llm, calls } = fakeLLM({
      deliverable: { kind: "comic", title: "T", summary: "s", blocks: [{ type: "text", body: "ok" }] },
    });
    const adapter = new StructuredReasoningAdapter(llm);
    await adapter.composeDeliverable({
      goal: "A comic about the SpaceX IPO",
      role: "Manager",
      objective: "assemble",
      sources: [],
      inputs: [
        {
          fromRole: "Research Agent",
          objective: "gather facts",
          deliverable: {
            kind: "report",
            title: "Facts",
            summary: "SpaceX IPO priced at $X.",
            blocks: [{ type: "text", heading: "Pricing", body: "SpaceX IPO priced at $X." }],
          },
        },
      ],
    });
    const prompt = calls[0]!.user;
    expect(prompt).toContain("INPUT DELIVERABLES");
    expect(prompt).toContain("Research Agent");
    expect(prompt).toContain("SpaceX IPO priced at $X.");
  });

  it("carries an image source forward as a valid image block (comic panel)", async () => {
    const { llm } = fakeLLM({
      deliverable: {
        kind: "comic",
        title: "SpaceX IPO — a comic",
        summary: "One panel.",
        blocks: [{ type: "image", caption: "Panel 1: liftoff", capabilityId: "cap_img" }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);
    const d = await adapter.composeDeliverable({
      goal: "Draw a SpaceX IPO comic",
      role: "Illustrator",
      objective: "draw it",
      sources: [
        {
          capabilityId: "cap_img",
          name: "Venice image — panel 1",
          buyerRole: "Illustrator",
          // The kind:image marker is what lets an image block cite it.
          data: { kind: "image", prompt: "a rocket at dawn", data: { imageDataUrl: "data:…", format: "webp" } },
        },
      ],
      inputs: [],
    });
    expect(d.kind).toBe("comic");
    expect(d.blocks[0]).toEqual({ type: "image", capabilityId: "cap_img", caption: "Panel 1: liftoff" });
  });

  it("dedups identical source payloads so duplicates don't crowd the prompt or citations", async () => {
    const { llm, calls } = fakeLLM({
      deliverable: {
        kind: "report",
        title: "T",
        summary: "s",
        blocks: [{ type: "text", heading: "h", body: "b", cites: ["cap_a", "cap_dupe"] }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    // Three agents pulled the SAME cached dataset (byte-identical), plus one distinct.
    const aiMarkets = { coins: [{ id: "bittensor", market_cap: 2_050_951_668 }] };
    const d = await adapter.composeDeliverable({
      goal: "AI x crypto",
      role: "Manager",
      objective: "compose",
      sources: [
        { capabilityId: "cap_a", name: "AI markets", buyerRole: "Analyst", data: aiMarkets },
        { capabilityId: "cap_dupe", name: "AI markets", buyerRole: "Researcher", data: aiMarkets },
        { capabilityId: "cap_b", name: "Trending", buyerRole: "Writer", data: { trending: ["x"] } },
      ],
      inputs: [],
    });

    const prompt = calls[0]!.user;
    // The duplicate payload appears once, under the FIRST source's id.
    expect(prompt).toContain("capabilityId=cap_a");
    expect(prompt).not.toContain("capabilityId=cap_dupe");
    expect(prompt).toContain("capabilityId=cap_b");
    // A citation to the dropped duplicate id is therefore not a known source.
    expect(d.blocks[0]!.cites).toEqual(["cap_a"]);
  });

  it("compacts oversized payloads so the compose prompt fits the context window", async () => {
    const { llm, calls } = fakeLLM({
      deliverable: {
        kind: "report",
        title: "Findings",
        summary: "ok",
        blocks: [{ type: "text", heading: "h", body: "b", cites: ["cap_big"] }],
      },
    });
    const adapter = new StructuredReasoningAdapter(llm);

    // A realistically huge purchased payload: long description + a big chart
    // series. Verbatim this would be hundreds of KB.
    await adapter.composeDeliverable({
      goal: "Assess BTC",
      role: "Manager",
      objective: "compose",
      sources: [
        {
          capabilityId: "cap_big",
          name: "BTC detail",
          buyerRole: "Research Agent",
          data: {
            id: "bitcoin",
            description: { en: "lorem ".repeat(20_000) },
            market_data: { current_price: { usd: 62572 } },
            prices: Array.from({ length: 4_000 }, (_, i) => [i, i]),
          },
        },
      ],
      inputs: [],
    });

    const prompt = calls[0]!.user;
    // The whole prompt comfortably fits Venice's 131k-token window (~4 chars/token).
    expect(prompt.length).toBeLessThan(120_000);
    // The citable number survived; the bulky description did not.
    expect(prompt).toContain('"usd": 62572');
    expect(prompt).not.toContain("lorem lorem");
  });

  it("deliverableToText flattens a deliverable for upstream context", () => {
    const text = deliverableToText({
      kind: "report",
      title: "Title",
      summary: "Sum.",
      blocks: [
        { type: "text", heading: "H", body: "Body." },
        { type: "image", caption: "A panel" },
      ] as never,
    });
    expect(text).toContain("Title — Sum.");
    expect(text).toContain("H: Body.");
    expect(text).toContain("[image: A panel]");
  });
});
