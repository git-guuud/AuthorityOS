/**
 * OrchestrationEngine — drives a mission's authority lifecycle.
 *
 * The engine owns the *sequence* of authority decisions and keeps the mission
 * store and the event stream consistent. It performs NO chain / Venice / x402
 * work itself — every such action goes through a {@link Ports} interface, so
 * swapping the mock adapters for real ones (Days 3–5) never touches this file.
 *
 * Lifecycle (mirrors the demo script in design.md):
 *   root (Smart Account)
 *     → planning:  Manager designs the org (ReasoningPort)
 *     → executing: delegate Manager + specialists (DelegationPort)
 *                  each specialist runs its action plan — may buy a capability
 *                  (PaymentPort / x402) or spawn a sub-agent (redelegation)
 *                  then: the Manager synthesizes the mission report from the
 *                  purchased payloads (ReasoningPort) — the artifact that remains
 *     → dissolving: revoke every delegation, agents fade
 *     → completed
 */

import type {
  Address,
  Agent,
  AgentKind,
  AuthorityEvent,
  Budget,
  Capability,
  CapabilityFailure,
  Caveat,
  Collaboration,
  Delegation,
  Deliverable,
  Mission,
  MissionReport,
  MissionStatus,
  OrgCapability,
  OrgGraph,
  OrgNode,
  TokenAmount,
  Transaction,
} from "@authorityos/shared";
import { compactSourceData } from "../adapters/reasoning/core.js";
import {
  countDiscoveries,
  fallbackOrgGraph,
  topoOrder,
  validateOrgGraph,
} from "./orgGraph.js";
import type { MissionState, Store } from "../store.js";
import type {
  AgentIdentity,
  Clock,
  DeliverableInput,
  EventSink,
  IdGenerator,
  Ports,
  ReportSource,
  TxReceipt,
} from "../ports/index.js";

/** Optional pre-supplied inputs for a run (Option A: the browser pre-mints the
 * Manager identity so it can sign the root → Manager delegation before the run). */
export interface RunMissionOptions {
  /** Reuse this Manager identity instead of minting a fresh one mid-run. */
  managerIdentity?: AgentIdentity;
  /**
   * Single-hop x402 settle proof (SINGLE_HOP_PROOF=1). Collapses the lifecycle to
   * just root → Manager: the Manager is the *sole buyer*, so the redemption chain
   * is exactly the browser-granted ERC-7715 root permission — no intermediate
   * agent Smart Accounts that aren't yet valid ERC-7710 signers. The Manager buys
   * this one capability, then the institution dissolves. The normal multi-agent
   * flow is left untouched (this is purely additive, gated by its presence). See
   * STATUS.md step 3 / the ERC-7715 pivot continuation plan.
   */
  singleHopProof?: { name: string; endpoint: string; price: TokenAmount };
  /**
   * Rogue-agent containment beat (ROGUE_BEAT=1). After the normal work queue
   * drains (before report synthesis), the LAST planned specialist goes rogue:
   * it attempts a purchase priced over its remaining delegated budget, which the
   * budget-cap caveat blocks (`capability.failed`, code `budget-cap-exceeded`).
   * It then waits a bounded window (~45 s) to be FIRED mid-mission
   * (`POST /missions/:id/agents/:agentId/fire`): once its delegation is revoked,
   * it attempts one more — this time in-budget — purchase, which fails with
   * `authority-revoked` (the discarded grant provably stops working). If nobody
   * fires it, the beat times out and the mission simply continues, so the same
   * run is performable live and safe as a recorded fallback. `endpoint` is a
   * real seller URL for honesty, but the blocked buys never fetch it.
   */
  rogueBeat?: { endpoint: string };
}

export interface EngineDeps {
  store: Store;
  events: EventSink;
  ports: Ports;
  clock: Clock;
  ids: IdGenerator;
}

/** Hard ceiling on agents per mission — guardrail against runaway spawning. */
const MAX_AGENTS = 12;

/**
 * Pacing beat between relaying a tx (submitted, in-flight) and its confirmation.
 * Gives the live graph a visible "authority in flight" phase — animated pending
 * edge / submitted tx — before it settles. With the mock adapters both phases
 * are synthesized locally and flagged `mocked: true`; the real x402 settlement
 * drives a payment's confirmation (delegations settle off-chain) through this
 * same submit → confirm seam. In tests `clock.sleep` is a no-op, so the two
 * phases still emit as distinct events without real delay.
 */
const CONFIRM_MS = 350;

/**
 * Rogue beat pacing: how long the rogue specialist waits to be fired before the
 * beat times out and the mission continues (ticks × ms ≈ 45 s live; in tests
 * `clock.sleep` is a no-op so the bounded loop drains instantly).
 */
const ROGUE_WAIT_TICKS = 90;
const ROGUE_TICK_MS = 500;
/** What the rogue tries to buy beyond its cap (a real seller URL, never fetched). */
const ROGUE_OVERSPEND_NAME = "Institutional Data Archive (bulk)";
/** The in-budget purchase the FIRED rogue attempts — blocked by revocation. */
const ROGUE_RETRY_NAME = "Venice reasoning";

/**
 * Flat marketplace price each specialist's work product lists at ($0.10 USDC).
 * Deliberately small: the inter-agent economy's point is the mechanism (a real
 * x402 settle between agents, bounded by the buyer's delegated cap), not the
 * amounts.
 */
const WORK_PRODUCT_PRICE: TokenAmount = "100000";

/**
 * Hard ceiling on runtime peer requests one agent may make in a single run — a
 * guardrail so a misbehaving brain can't make an agent fire off an unbounded
 * fan of `request-from-peer` actions (each is a real x402 settle from its budget).
 */
const MAX_PEER_REQUESTS_PER_AGENT = 2;

/** Normalize a role label to a comparison key (for resolving a peer by role). */
function roleKey(role: string): string {
  return role.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function makeBudget(allocated: TokenAmount, spent: TokenAmount = "0"): Budget {
  return {
    allocated,
    spent,
    remaining: (BigInt(allocated) - BigInt(spent)).toString(),
  };
}

function requireAddress(agent: Agent): Address {
  if (!agent.address) {
    throw new Error(`agent ${agent.id} (${agent.role}) has no on-chain address`);
  }
  return agent.address;
}

/**
 * A minimal single-text-block {@link Deliverable} from an agent's closing
 * summary — used as interim context for discovery children, and as the fallback
 * when an agent bought nothing and received no inputs (so it still hands a
 * well-formed deliverable up, without an LLM call).
 */
function textDeliverable(role: string, objective: string, summary: string): Deliverable {
  const body =
    summary && summary.trim().length > 0 ? summary : `${role} completed: ${objective}.`;
  return {
    kind: "note",
    title: `${role} — ${objective}`,
    summary: body.length > 200 ? `${body.slice(0, 197)}…` : body,
    blocks: [{ type: "text", body }],
  };
}

/**
 * The payload a capability contributes to report synthesis. A work product
 * (bought from a peer agent — `sellerAgentId != null`) re-embeds the specialist's
 * raw purchases under `purchasedSources`; those very payloads are ALSO present as
 * their own data sources (the specialist's direct buys). Feeding both double-feeds
 * the same numbers into the brain. So for a work product we strip the nested copy
 * and keep only the specialist's findings/narrative — the data arrives once (from
 * the raw source), and the work product adds interpretation rather than duplicate
 * figures. Raw purchases pass through unchanged.
 */
function reportSourceData(capability: Capability, raw: unknown): unknown {
  if (
    capability.sellerAgentId == null ||
    !raw ||
    typeof raw !== "object" ||
    !("purchasedSources" in raw)
  ) {
    return raw;
  }
  const { purchasedSources: _drop, ...narrative } = raw as Record<string, unknown>;
  return narrative;
}

/**
 * Pull the renderable image out of a purchased payload, if it is a Venice image
 * buy. The gateway envelope nests the data URL at `data.imageDataUrl` (the seller
 * `VeniceResult` shape; the mock PaymentPort mirrors it); we also accept a
 * top-level `imageDataUrl` defensively. Only a real `data:image/...` URL is
 * surfaced — anything else (a web-search/reasoning payload, a resold work product
 * whose image was already compacted away) yields `undefined`, so non-image
 * capabilities never carry one. This is the ONLY slice of the (otherwise
 * engine-internal) payload that rides in the snapshot, so the report can render
 * an illustrated artifact whose visuals trace to the buy's on-chain settle.
 */
export function extractImageDataUrl(payload: unknown): string | undefined {
  const candidate = (value: unknown): string | undefined => {
    if (!value || typeof value !== "object") return undefined;
    const url = (value as Record<string, unknown>).imageDataUrl;
    return typeof url === "string" && url.startsWith("data:image") ? url : undefined;
  };
  if (!payload || typeof payload !== "object") return undefined;
  const env = payload as Record<string, unknown>;
  return candidate(env.data) ?? candidate(env);
}

/**
 * What a graph node produced once it finished running — threaded to its
 * downstream `dependsOn` nodes as context so the DAG is real (a node decides its
 * actions having seen its dependencies' work). Engine-internal.
 */
interface NodeOutput {
  role: string;
  objective: string;
  /** The node's closing findings. */
  summary: string;
  /** Compacted payload of its first acquired capability (discovery-count context). */
  data: unknown;
  /** The deliverable this node composed — threaded to dependents + the Manager. */
  deliverable: Deliverable;
}

/** A finished worker the trade phase can list + sell, plus its composed deliverable. */
interface FinishedWorker {
  agent: Agent;
  objective: string;
  summary: string;
  deliverable: Deliverable;
}

export class OrchestrationEngine {
  constructor(private readonly deps: EngineDeps) {}

  /** Run a mission to completion. Catches and records failures as `failed`. */
  async runMission(mission: Mission, opts: RunMissionOptions = {}): Promise<void> {
    const state = this.deps.store.get(mission.id);
    if (!state) return;
    try {
      await this.execute(state, opts);
    } catch (err) {
      console.error("[engine] mission failed:", err);
      this.setMissionStatus(state, "failed");
    }
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  private async execute(
    state: MissionState,
    opts: RunMissionOptions,
  ): Promise<void> {
    if (opts.singleHopProof) {
      await this.executeSingleHopProof(state, opts, opts.singleHopProof);
      return;
    }

    const { ports, clock } = this.deps;
    const mission = state.mission;

    // Root node = the user's MetaMask Smart Account, source of all authority.
    const root = this.addAgent(state, {
      kind: "root",
      role: "Smart Account",
      status: "active",
      address: mission.rootAccount,
      parentId: null,
      budget: makeBudget(mission.budget),
    });

    await clock.sleep(400);
    this.setMissionStatus(state, "planning");

    // Manager Agent designs the institution as a reasoned org GRAPH. The graph
    // is the Manager's output, not a hardcoded roster — so we validate it before
    // executing (acyclic, refs resolve, budgets ≤ cap, growth bounded). A graph
    // that fails validation is replaced by a deterministic fallback so a
    // misbehaving brain can never crash a live mission (crash insurance).
    let graph = await ports.reasoning.planOrg({
      goal: mission.goal,
      budget: mission.budget,
    });
    const validation = validateOrgGraph(graph, mission.budget);
    if (!validation.ok) {
      console.warn(
        "[engine] planOrg returned an invalid org graph; running the deterministic fallback:",
        validation.errors,
      );
      graph = fallbackOrgGraph(mission.budget);
    }

    const manager = await this.createAgent(state, {
      parent: root,
      kind: "manager",
      role: "Manager Agent",
      budgetCap: graph.managerBudget,
      caveats: [
        {
          type: "budget-cap",
          description: "Total mission budget",
          value: graph.managerBudget,
        },
      ],
      // Option A: the browser pre-minted the Manager SA so it could be the
      // delegate of the root → Manager delegation it signed. Reuse that exact
      // identity (don't mint a second one) so the signed delegation matches.
      identity: opts.managerIdentity,
    });

    await clock.sleep(400);
    this.setMissionStatus(state, "executing");

    // Topologically execute the graph: each node forms via a real ERC-7710
    // delegation, runs once its dependencies have produced their output (threaded
    // to it as context), grows sub-teams via redelegation when it discovers it
    // needs them, and gate nodes review + fire. Returns every finished worker.
    const { workers: completed, topOutputs } = await this.executeGraph(state, manager, graph);

    // Rogue beat: pick the last finished worker that still holds authority (a
    // gate may have already fired one). It overspends, then waits to be fired.
    const rogueAgentId = opts.rogueBeat
      ? [...completed].reverse().find((c) => !this.authorityRevoked(state, c.agent.id))
          ?.agent.id
      : undefined;

    // Agent-to-agent x402 economy: every finished specialist LISTS its work
    // product on the marketplace (payTo = its own address) and the Manager BUYS
    // it from its delegated budget — so the report below is assembled from
    // purchased parts and every inter-agent settle moves USDC along an org edge.
    await this.tradeWorkProducts(state, manager, completed);

    // Rogue beat (demo): the rogue overspends (caveat blocks it), then waits to
    // be fired; the rest of the lifecycle continues regardless of the outcome.
    if (opts.rogueBeat && rogueAgentId) {
      await this.runRogueBeat(state, rogueAgentId, opts.rogueBeat);
    }

    // All purchases are in → the Manager composes the mission's final artifact
    // from its specialists' deliverables (its shape follows the goal — a report,
    // a comic, …), citing the purchased payloads for provenance.
    await this.composeFinalArtifact(state, manager, topOutputs);

    // Mission done → dissolve the institution back to the root account.
    await clock.sleep(400);
    this.setMissionStatus(state, "dissolving");
    await this.dissolve(state);

    this.setMissionStatus(state, "completed");
  }

  /**
   * Single-hop proof lifecycle (SINGLE_HOP_PROOF=1): root → Manager → one x402
   * buy → dissolve. The Manager is the buyer, so the redemption chain is exactly
   * the browser-granted ERC-7715 root permission (the only edge proven to satisfy
   * the facilitator's EIP-7702 requirement). No specialists / sub-agents are
   * minted — intermediate agent SAs aren't yet valid ERC-7710 signers (the
   * deferred multi-hop step). This bypasses the ReasoningPort so the proof is
   * deterministic and depends only on the on-chain settle.
   */
  private async executeSingleHopProof(
    state: MissionState,
    opts: RunMissionOptions,
    capability: { name: string; endpoint: string; price: TokenAmount },
  ): Promise<void> {
    const { clock } = this.deps;
    const mission = state.mission;

    const root = this.addAgent(state, {
      kind: "root",
      role: "Smart Account",
      status: "active",
      address: mission.rootAccount,
      parentId: null,
      budget: makeBudget(mission.budget),
    });

    await clock.sleep(400);
    this.setMissionStatus(state, "planning");

    // Delegate the full mission budget to the Manager — the ERC-7715 grantee and,
    // for this proof, the sole buyer. Reuse the pre-minted identity (Option A) so
    // the browser-signed grant's delegate matches.
    const manager = await this.createAgent(state, {
      parent: root,
      kind: "manager",
      role: "Manager Agent",
      budgetCap: mission.budget,
      caveats: [
        { type: "budget-cap", description: "Total mission budget", value: mission.budget },
      ],
      identity: opts.managerIdentity,
    });

    await clock.sleep(400);
    this.setMissionStatus(state, "executing");

    // The Manager itself buys one capability, redeeming the root → Manager grant
    // against the x402 seller — the single hop we're proving settles.
    await this.buyCapability(state, manager, capability);
    this.updateAgent(state, manager.id, { status: "idle" });

    await clock.sleep(400);
    this.setMissionStatus(state, "dissolving");
    await this.dissolve(state);

    this.setMissionStatus(state, "completed");
  }

  /**
   * Topologically execute a reasoned org graph. Each node, in dependency order,
   * forms via a real ERC-7710 delegation (Manager → node), then either:
   *   - GATE: reviews its `dependsOn` agents and may flag/fire (no work of its own);
   *   - WORKER: runs its reasoning-decided actions with its dependencies' outputs
   *     threaded in as context, and — if it declared `spawnOnDiscovery` — grows a
   *     sub-team via real redelegation from what it discovered.
   * Returns every finished worker (gates excluded) for the trade phase.
   */
  private async executeGraph(
    state: MissionState,
    manager: Agent,
    graph: OrgGraph,
  ): Promise<{ workers: FinishedWorker[]; topOutputs: NodeOutput[] }> {
    const order = topoOrder(graph);
    const nodeById = new Map(graph.nodes.map((n) => [n.id, n] as const));
    const nodeAgent = new Map<string, Agent>(); // node id → its specialist agent
    const nodeOutput = new Map<string, NodeOutput>();
    const completed: FinishedWorker[] = [];

    for (const nodeId of order) {
      const node = nodeById.get(nodeId);
      if (!node) continue;
      if (state.agents.size >= MAX_AGENTS) {
        console.warn(`[engine] MAX_AGENTS reached; skipping node "${node.role}"`);
        break;
      }

      // The Manager delegates this node its budget cap (manager → node edge).
      const agent = await this.createAgent(state, {
        parent: manager,
        kind: "specialist",
        role: node.role,
        budgetCap: node.budget,
        caveats: [
          { type: "budget-cap", description: `${node.role} budget`, value: node.budget },
        ],
      });
      nodeAgent.set(nodeId, agent);

      // Its dependencies' outputs become its context.
      const deps = node.dependsOn
        .map((id) => nodeOutput.get(id))
        .filter((o): o is NodeOutput => o != null);

      if (node.gate) {
        const reviewed = node.dependsOn
          .map((id) => nodeAgent.get(id))
          .filter((a): a is Agent => a != null);
        await this.runGateNode(state, agent, reviewed);
        continue; // a gate produces no work product
      }

      const result = await this.runNodeWork(state, agent, {
        role: node.role,
        objective: node.objective,
        budget: agent.budget,
        capabilities: node.capabilities,
        deps,
        spawnOnDiscovery: node.spawnOnDiscovery,
        allowReasoningSpawn: true,
        // Every worker finished so far is a peer this node can call on at runtime
        // (a lateral interdependency the Manager didn't plan). Snapshot the list
        // BEFORE this node runs so it can't (yet) request from things spawned later.
        peers: [...completed],
        allowPeerRequests: true,
      });
      nodeOutput.set(nodeId, result.output);
      completed.push({
        agent,
        objective: node.objective,
        summary: result.output.summary,
        deliverable: result.output.deliverable,
      });
      completed.push(...result.children);
    }

    // The Manager composes the final artifact from the SINK nodes — those no other
    // node depends on (each already folds its upstream chain in, since every node
    // composes from its dependencies). A flat graph → every node is a sink.
    const dependedOn = new Set(graph.nodes.flatMap((n) => n.dependsOn));
    const topOutputs = [...nodeOutput.entries()]
      .filter(([id]) => !dependedOn.has(id))
      .map(([, o]) => o);

    return { workers: completed, topOutputs };
  }

  /**
   * Run one worker agent's reasoning-decided actions, with its dependencies'
   * outputs threaded in as context. Returns its {@link NodeOutput} (findings +
   * the data it bought, for downstream nodes) plus any sub-agents it grew (from a
   * reasoning `spawn-subagent` and/or its declared `spawnOnDiscovery`).
   */
  private async runNodeWork(
    state: MissionState,
    agent: Agent,
    ctx: {
      role: string;
      objective: string;
      budget: Budget;
      capabilities?: OrgCapability[];
      deps: NodeOutput[];
      spawnOnDiscovery?: OrgNode["spawnOnDiscovery"];
      /** Children don't spawn further (bounds the tree); only nodes do. */
      allowReasoningSpawn: boolean;
      /** Peers this agent may call on via `request-from-peer` (lateral edges). */
      peers: FinishedWorker[];
      /** Children / peer-fulfilment passes can't request peers (bounds recursion). */
      allowPeerRequests: boolean;
    },
  ): Promise<{ output: NodeOutput; children: FinishedWorker[] }> {
    const { ports, clock } = this.deps;
    const children: FinishedWorker[] = [];
    // Deliverables this agent obtained from peers at runtime (request-from-peer),
    // threaded into its own composition as additional inputs.
    const peerInputs: DeliverableInput[] = [];
    // The inter-agent capabilities those peer requests created — excluded from
    // this agent's OWN sources at compose time, since the peer's work arrives as
    // a clean INPUT deliverable (feeding both would double-count it).
    const peerCapIds = new Set<string>();
    let peerRequestCount = 0;
    let summary = "";

    // Peers we'll actually advertise / resolve against: not this agent, still
    // holding authority (a fired peer can't be paid).
    const availablePeers = ctx.allowPeerRequests
      ? ctx.peers.filter(
          (p) => p.agent.id !== agent.id && !this.authorityRevoked(state, p.agent.id),
        )
      : [];

    const actions = await ports.reasoning.planAgentActions({
      agentRole: ctx.role,
      objective: ctx.objective,
      budget: ctx.budget,
      missionGoal: state.mission.goal,
      capabilities: ctx.capabilities,
      dependencies: ctx.deps.map((d) => ({
        role: d.role,
        objective: d.objective,
        deliverable: d.deliverable,
      })),
      peers: availablePeers.map((p) => ({
        role: p.agent.role,
        summary: p.summary || p.objective,
      })),
    });

    for (const action of actions) {
      switch (action.type) {
        case "buy-capability":
          await this.buyCapability(state, agent, action);
          break;

        case "spawn-subagent": {
          if (!ctx.allowReasoningSpawn) break; // children are leaves
          const child = await this.redelegateChild(
            state,
            agent,
            action.role,
            action.budget,
          );
          if (child) {
            const childOut = await this.runLeafWork(
              state,
              child,
              action.role,
              action.objective,
              ctx.deps,
            );
            children.push({
              agent: child,
              objective: action.objective,
              summary: childOut.summary,
              deliverable: childOut.deliverable,
            });
          }
          break;
        }

        case "request-from-peer": {
          // A runtime interdependency: ask an existing peer for help the plan
          // didn't anticipate. Bounded, and a no-op if the peer can't be resolved.
          if (!ctx.allowPeerRequests) break;
          if (peerRequestCount >= MAX_PEER_REQUESTS_PER_AGENT) break;
          const peer = this.resolvePeer(availablePeers, action.peerRole, agent.id);
          if (!peer) break; // hallucinated / fired / self — drop cleanly
          peerRequestCount++;
          const result = await this.requestFromPeer(state, agent, peer, action.ask);
          if (result) {
            peerInputs.push(result.input);
            peerCapIds.add(result.capabilityId);
          }
          break;
        }

        case "report-done":
          summary = action.summary;
          this.updateAgent(state, agent.id, { status: "idle" });
          break;
      }
      await clock.sleep(300);
    }

    const data = this.nodeData(state, agent.id);

    // Bounded data-driven growth: read what it bought, spawn ≤ maxChildren helpers
    // via real redelegation. They get the node's findings-so-far as interim context
    // (its FINAL deliverable is composed below, FROM these children).
    if (ctx.spawnOnDiscovery) {
      const interim: NodeOutput = {
        role: ctx.role,
        objective: ctx.objective,
        summary,
        data,
        deliverable: textDeliverable(ctx.role, ctx.objective, summary),
      };
      const grown = await this.spawnDiscoveryChildren(
        state,
        agent,
        ctx.spawnOnDiscovery,
        interim,
      );
      children.push(...grown);
    }

    // This agent composes its OWN deliverable from what it bought + the
    // deliverables it received (its dependencies', its children's, and any it
    // obtained from peers at runtime) — the same recursive operation the Manager
    // uses for the final artifact.
    const deliverable = await this.composeAgentDeliverable(
      state,
      agent,
      ctx.role,
      ctx.objective,
      summary,
      ctx.deps,
      children,
      peerInputs,
      peerCapIds,
    );

    const output: NodeOutput = { role: ctx.role, objective: ctx.objective, summary, data, deliverable };
    return { output, children };
  }

  /**
   * `spawnOnDiscovery` execution: how many helpers the node discovered it needs
   * (derived from the data it bought, capped at `maxChildren`), each formed via a
   * real ERC-7710 redelegation from the node's own authority and run as a leaf.
   */
  private async spawnDiscoveryChildren(
    state: MissionState,
    parent: Agent,
    spawn: NonNullable<OrgNode["spawnOnDiscovery"]>,
    parentOutput: NodeOutput,
  ): Promise<FinishedWorker[]> {
    const children: FinishedWorker[] = [];
    const count = this.discoveryCount(parentOutput, spawn.maxChildren);
    for (let i = 0; i < count; i++) {
      if (state.agents.size >= MAX_AGENTS) break;
      if (this.authorityRevoked(state, parent.id)) break;
      const role = `${spawn.childRole} ${i + 1}`;
      const objective = `Deep-dive segment ${i + 1} discovered by the ${parent.role}.`;
      const child = await this.redelegateChild(state, parent, role, spawn.perItemBudget);
      if (!child) break;
      const childOut = await this.runLeafWork(state, child, role, objective, [parentOutput]);
      children.push({
        agent: child,
        objective,
        summary: childOut.summary,
        deliverable: childOut.deliverable,
      });
    }
    return children;
  }

  /**
   * Items the node "discovered" in what it bought → how many sub-agents to spawn,
   * always ≥ 1 and capped at `maxChildren`. When the payload carries no countable
   * array, default to the node's full `maxChildren` complement.
   */
  private discoveryCount(output: NodeOutput, maxChildren: number): number {
    const found = countDiscoveries(output.data);
    const n = found > 0 ? found : maxChildren;
    return Math.max(1, Math.min(maxChildren, n));
  }

  /**
   * Run a spawned child (or any leaf): its reasoning actions, but it never spawns
   * further and never grows a sub-team — keeping the tree bounded. Returns its
   * closing summary (its work product in the trade phase).
   */
  private async runLeafWork(
    state: MissionState,
    agent: Agent,
    role: string,
    objective: string,
    deps: NodeOutput[],
  ): Promise<NodeOutput> {
    const result = await this.runNodeWork(state, agent, {
      role,
      objective,
      budget: agent.budget,
      deps,
      allowReasoningSpawn: false,
      peers: [],
      allowPeerRequests: false,
    });
    return result.output;
  }

  /**
   * Redelegate a subset of an agent's authority to a fresh child (ERC-7710
   * redelegation). Returns null (skipping) when the agent cap is hit or the
   * parent's own grant has been revoked — a fired agent can't redelegate.
   */
  private async redelegateChild(
    state: MissionState,
    parent: Agent,
    role: string,
    budget: TokenAmount,
  ): Promise<Agent | null> {
    if (state.agents.size >= MAX_AGENTS) {
      console.warn(`[engine] MAX_AGENTS reached; skipping spawn of "${role}"`);
      return null;
    }
    if (this.authorityRevoked(state, parent.id)) {
      console.warn(
        `[engine] ${parent.role} was revoked mid-mission; skipping spawn of "${role}"`,
      );
      return null;
    }
    return this.createAgent(state, {
      parent,
      kind: "specialist",
      role,
      budgetCap: budget,
      caveats: [{ type: "budget-cap", description: `${role} budget`, value: budget }],
      redelegate: true, // subset of the parent's own authority
    });
  }

  /**
   * Resolve a `request-from-peer` action's `peerRole` to an actual finished
   * worker. Matches on a normalized role key (exact first, then prefix), never
   * the requester itself. Returns null for a role nobody has — a hallucinated
   * peer is dropped, not an error.
   */
  private resolvePeer(
    peers: FinishedWorker[],
    peerRole: string,
    selfId: string,
  ): FinishedWorker | null {
    const want = roleKey(peerRole);
    if (want.length === 0) return null;
    const candidates = peers.filter((p) => p.agent.id !== selfId);
    return (
      candidates.find((p) => roleKey(p.agent.role) === want) ??
      candidates.find((p) => roleKey(p.agent.role).startsWith(want)) ??
      candidates.find((p) => want.startsWith(roleKey(p.agent.role))) ??
      null
    );
  }

  /**
   * Execute a runtime peer request (`request-from-peer`) — the LATERAL,
   * dynamically-formed interdependency that makes the org a true graph rather
   * than a delegation tree:
   *
   *   1. Record the collaboration edge as `requested` (it appears in the graph).
   *   2. Enforce the requester's budget cap UP FRONT: if it can't cover the
   *      peer's flat fee from its remaining delegated budget, the request is
   *      `declined` (the same ERC-7710 caveat that bounds buys bounds collaboration).
   *   3. The peer RE-ENGAGES — a bounded fulfilment pass on the ask (it may buy
   *      one capability from its OWN budget, but never spawns and never chains
   *      further peer requests), producing a fresh deliverable.
   *   4. The peer lists that work and the requester BUYS it — a real inter-agent
   *      x402 settle (requester's budget → the peer), the same path the trade
   *      phase uses. The resulting capability is the edge's on-chain provenance.
   *
   * Returns the peer's deliverable (threaded into the requester's composition)
   * and the capability id of the settle, or null if the request didn't complete.
   */
  private async requestFromPeer(
    state: MissionState,
    requester: Agent,
    peer: FinishedWorker,
    ask: string,
  ): Promise<{ input: DeliverableInput; capabilityId: string } | null> {
    // A revoked requester can't pay; a revoked peer can't be paid.
    if (this.authorityRevoked(state, requester.id)) return null;
    if (this.authorityRevoked(state, peer.agent.id)) return null;

    const collab = this.addCollaboration(state, {
      fromAgentId: requester.id,
      toAgentId: peer.agent.id,
      ask,
    });

    // Budget-cap guardrail, up front: the requester must afford the peer's fee.
    const buyer = state.agents.get(requester.id)!;
    if (BigInt(buyer.budget.remaining) < BigInt(WORK_PRODUCT_PRICE)) {
      this.resolveCollaboration(state, collab.id, {
        status: "declined",
        declineReason:
          `${requester.role} couldn't cover the peer's fee from its remaining ` +
          `delegated budget (${buyer.budget.remaining}) — bounded by its budget-cap caveat`,
      });
      return null;
    }

    // The peer re-engages: a bounded fulfilment pass on the ask. Its own prior
    // output is threaded back in as context so it builds on what it already did.
    // Flip it back to `working` so the re-engagement is visible in the live graph
    // (its `report-done` returns it to `idle`).
    this.updateAgent(state, peer.agent.id, { status: "working" });
    const peerAgent = state.agents.get(peer.agent.id)!;
    const priorOutput: NodeOutput = {
      role: peerAgent.role,
      objective: peer.objective,
      summary: peer.summary,
      data: this.nodeData(state, peerAgent.id),
      deliverable: peer.deliverable,
    };
    const fulfilment = await this.runNodeWork(state, peerAgent, {
      role: peerAgent.role,
      objective: ask,
      budget: state.agents.get(peerAgent.id)!.budget,
      deps: [priorOutput],
      allowReasoningSpawn: false,
      peers: [],
      allowPeerRequests: false,
    });

    // The peer lists its answer; the requester buys it (real inter-agent x402).
    const cap = await this.sellWorkProduct(state, requester, state.agents.get(peerAgent.id)!, {
      name: `${peerAgent.role} → ${requester.role} (requested)`,
      objective: ask,
      summary: fulfilment.output.summary,
      deliverable: fulfilment.output.deliverable,
    });
    if (!cap) {
      this.resolveCollaboration(state, collab.id, {
        status: "declined",
        declineReason: `the inter-agent x402 settle to the ${peerAgent.role} did not complete`,
      });
      return null;
    }

    this.resolveCollaboration(state, collab.id, {
      status: "fulfilled",
      capabilityId: cap.id,
    });
    return {
      input: {
        fromRole: peerAgent.role,
        objective: ask,
        deliverable: fulfilment.output.deliverable,
      },
      capabilityId: cap.id,
    };
  }

  /**
   * A GATE node's review (the rogue beat, made organic): it evaluates each of its
   * `dependsOn` agents and FIRES any that breached its delegated budget — i.e.
   * recorded a `failed` capability (a buy the budget-cap caveat blocked). Firing
   * reuses the exact off-chain revocation teardown dissolution uses, so the
   * flagged agent's authority provably stops working. A clean agent passes.
   */
  private async runGateNode(
    state: MissionState,
    gate: Agent,
    reviewed: Agent[],
  ): Promise<void> {
    this.updateAgent(state, gate.id, { status: "working" });
    for (const dep of reviewed) {
      const breached = [...state.capabilities.values()].some(
        (c) => c.ownerAgentId === dep.id && c.status === "failed",
      );
      if (!breached) continue;
      const inbound = this.inboundDelegation(state, dep.id);
      if (!inbound || inbound.status === "revoked" || inbound.status === "revoking") {
        continue;
      }
      console.warn(
        `[engine] gate "${gate.role}" flagged "${dep.role}" (budget/authority breach) — firing`,
      );
      await this.revokeDelegation(state, inbound);
    }
    this.updateAgent(state, gate.id, { status: "idle" });
  }

  /** Compacted payload of an agent's first acquired capability (downstream context). */
  private nodeData(state: MissionState, agentId: string): unknown {
    const cap = [...state.capabilities.values()].find(
      (c) => c.ownerAgentId === agentId && c.status === "acquired",
    );
    return cap ? compactSourceData(state.capabilityData.get(cap.id) ?? null) : null;
  }

  /**
   * An agent's own purchased capabilities, as composition sources (with
   * provenance). `excludeIds` drops capabilities whose payload arrives by another
   * route (e.g. a peer-request settle whose deliverable is threaded as a clean
   * input deliverable instead) so the same work isn't double-fed to the model.
   */
  private agentSources(
    state: MissionState,
    agentId: string,
    excludeIds?: Set<string>,
  ): ReportSource[] {
    return [...state.capabilities.values()]
      .filter(
        (c) =>
          c.ownerAgentId === agentId &&
          c.status === "acquired" &&
          state.capabilityData.has(c.id) &&
          !excludeIds?.has(c.id),
      )
      .map((c) => ({
        capabilityId: c.id,
        name: c.name,
        buyerRole: state.agents.get(c.ownerAgentId)?.role ?? "Unknown Agent",
        data: reportSourceData(c, state.capabilityData.get(c.id)),
      }));
  }

  /**
   * Compose one agent's deliverable from what it bought (`sources`) + the
   * deliverables it received (its dependencies' + its children's). When it has
   * neither, fall back to a minimal text deliverable from its closing summary
   * (no LLM call) — a leaf that only did grunt work still hands something up.
   */
  private async composeAgentDeliverable(
    state: MissionState,
    agent: Agent,
    role: string,
    objective: string,
    summary: string,
    deps: NodeOutput[],
    children: FinishedWorker[],
    peerInputs: DeliverableInput[] = [],
    peerCapIds?: Set<string>,
  ): Promise<Deliverable> {
    // Peer-request settles arrive as `peerInputs` (clean deliverables), so drop
    // their capability payloads from this agent's raw sources to avoid double-feeding.
    const sources = this.agentSources(state, agent.id, peerCapIds);
    const inputs: DeliverableInput[] = [
      ...deps.map((d) => ({ fromRole: d.role, objective: d.objective, deliverable: d.deliverable })),
      ...children.map((c) => ({
        fromRole: c.agent.role,
        objective: c.objective,
        deliverable: c.deliverable,
      })),
      ...peerInputs,
    ];
    if (sources.length === 0 && inputs.length === 0) {
      return textDeliverable(role, objective, summary);
    }
    try {
      return await this.deps.ports.reasoning.composeDeliverable({
        goal: state.mission.goal,
        role,
        objective,
        sources,
        inputs,
      });
    } catch (err) {
      // A specialist's compose flake must NOT crash the graph — it hands up a
      // minimal deliverable from its summary, and the mission carries on. (The
      // Manager's final compose has its own failure path → report.failed.)
      console.warn(`[engine] ${role} deliverable composition failed; using summary:`, err);
      return textDeliverable(role, objective, summary);
    }
  }

  /**
   * The trade phase — coordination via prices, bounded by the delegation chain.
   * Each finished specialist packages its work (its closing findings + the
   * payloads it purchased) and lists it on the x402 marketplace with a `payTo`
   * it controls; the Manager then buys every listing through the SAME
   * buyCapability path as an external purchase, so the redemption chain still
   * roots at the user's EOA and the buyer's budget-cap caveat still bounds the
   * spend — but the settle pays a peer agent. Resilient per seller: a failed
   * listing/purchase is logged (or recorded as a failed capability) and the
   * rest of the trade — and the mission — continues.
   */
  private async tradeWorkProducts(
    state: MissionState,
    manager: Agent,
    workers: FinishedWorker[],
  ): Promise<void> {
    const { clock } = this.deps;

    for (const { agent, objective, summary, deliverable } of workers) {
      const seller = state.agents.get(agent.id);
      // A fired (revoked) agent doesn't get paid — its authority is gone.
      if (!seller || this.authorityRevoked(state, seller.id)) continue;
      await this.sellWorkProduct(state, manager, seller, {
        name: `${seller.role} — findings`,
        objective,
        summary,
        deliverable,
      });
      await clock.sleep(300);
    }
  }

  /**
   * One agent SELLS a work product to another via a real x402 settle — the
   * shared mechanic behind both the Manager's trade phase and a runtime
   * `request-from-peer`. The seller lists `{findings, deliverable, +its purchased
   * sources for provenance}` on the marketplace with a `payTo` it controls; the
   * buyer purchases it through the SAME budget-capped {@link buyCapability} path,
   * so the redemption chain still roots at the user's EOA and the buyer's
   * caveat still bounds the spend — but the settle pays the selling agent.
   * Resilient: a failed listing/purchase is logged and returns null (the caller
   * continues); a successful buy returns the acquired Capability.
   */
  private async sellWorkProduct(
    state: MissionState,
    buyer: Agent,
    seller: Agent,
    opts: { name: string; objective: string; summary: string; deliverable: Deliverable },
  ): Promise<Capability | null> {
    const { ports, clock } = this.deps;
    // Re-read the seller so its `capabilityIds` reflect anything it just bought
    // (a peer fulfilment pass may have purchased a fresh capability for the ask).
    const sellerNow = state.agents.get(seller.id) ?? seller;
    const content = {
      product: opts.name,
      seller: sellerNow.role,
      objective: opts.objective,
      findings: opts.summary,
      // The composed deliverable (its actual work product) travels with the
      // listing, so a buyer gets the structured artifact, not a blurb.
      deliverable: opts.deliverable,
      purchasedSources: sellerNow.capabilityIds
        .map((id) => state.capabilities.get(id))
        .filter((c): c is Capability => !!c && c.status === "acquired")
        .map((c) => ({
          capabilityId: c.id,
          name: c.name,
          // Compact the resold payload (same shrink as report synthesis): a raw
          // Venice payload (e.g. an image data URL or a long web-search answer)
          // could otherwise exceed the marketplace's request-body limit (HTTP 413).
          data: compactSourceData(state.capabilityData.get(c.id) ?? null),
        })),
    };

    try {
      const listing = await ports.payment.listWorkProduct({
        missionId: state.mission.id,
        sellerAddress: requireAddress(sellerNow),
        name: opts.name,
        description: `Work product sold by the ${sellerNow.role}: ${opts.objective}`,
        price: WORK_PRODUCT_PRICE,
        content,
      });
      this.publish(state, "product.listed", {
        agentId: sellerNow.id,
        name: opts.name,
        price: listing.price,
        endpoint: listing.endpoint,
      });
      await clock.sleep(300);

      // The buyer purchases it — a real x402 settle between agents.
      return await this.buyCapability(state, buyer, {
        name: opts.name,
        endpoint: listing.endpoint,
        price: listing.price,
        sellerAgentId: sellerNow.id,
      });
    } catch (err) {
      console.warn(
        `[engine] work-product sale failed (${sellerNow.role} → ${buyer.role}; mission continues):`,
        err,
      );
      return null;
    }
  }

  /**
   * The rogue-agent containment beat (see {@link RunMissionOptions.rogueBeat}).
   * Two failures, two different authority mechanisms, both judge-visible:
   *
   *   1. OVERSPEND — the rogue attempts a buy priced over its remaining budget.
   *      The delegation's budget-cap caveat blocks it (`budget-cap-exceeded`).
   *   2. REVOCATION — if the operator fires the rogue while it waits, its next
   *      attempt is IN budget but still fails (`authority-revoked`): the signed
   *      grant was discarded, so there is nothing left to redeem.
   *
   * If nobody fires it within the window, the beat times out and the agent goes
   * back to idle — the mission completes either way (deterministic fallback).
   */
  private async runRogueBeat(
    state: MissionState,
    rogueAgentId: string,
    beat: { endpoint: string },
  ): Promise<void> {
    const { clock } = this.deps;
    const rogue = state.agents.get(rogueAgentId);
    if (!rogue || this.authorityRevoked(state, rogue.id)) return;
    this.updateAgent(state, rogue.id, { status: "working" });

    // 1. The overspend: strictly above the remaining delegated budget, so the
    // budget-cap guard (mirroring the on-chain caveat) must reject it.
    const remaining = BigInt(state.agents.get(rogue.id)!.budget.remaining);
    await this.buyCapability(state, rogue, {
      name: ROGUE_OVERSPEND_NAME,
      endpoint: beat.endpoint,
      price: (remaining * 2n + 1_000_000n).toString(),
    });

    // 2. Wait (bounded) for the operator to fire the agent mid-mission.
    const fired = () => {
      const inbound = this.inboundDelegation(state, rogue.id);
      return !inbound || inbound.status === "revoked";
    };
    for (let tick = 0; tick < ROGUE_WAIT_TICKS && !fired(); tick++) {
      await clock.sleep(ROGUE_TICK_MS);
    }

    if (!fired()) {
      // Timed out un-fired: the rogue stands down and the mission continues.
      this.updateAgent(state, rogue.id, { status: "idle" });
      return;
    }

    // 3. Fired → one more attempt, this time within the old budget. It fails
    // anyway: the authority itself is gone, not just the headroom.
    const current = state.agents.get(rogue.id)!;
    const retryPrice = BigInt(current.budget.remaining) / 2n;
    await this.buyCapability(state, rogue, {
      name: ROGUE_RETRY_NAME,
      endpoint: beat.endpoint,
      price: (retryPrice > 0n ? retryPrice : 1n).toString(),
    });
  }

  /**
   * Fire an agent mid-mission: revoke its inbound delegation NOW (the same real
   * off-chain teardown dissolution uses — the signed grant is discarded, so it
   * can never again be presented for x402 redemption). The rest of the
   * institution keeps working; the fired agent's later buys fail with
   * `authority-revoked` and it can no longer redelegate. Only specialists can
   * be fired — the root holds the funds and the Manager owns the lifecycle.
   * Returns an HTTP-ready result instead of throwing (consumed by the fire
   * endpoint).
   */
  async fireAgent(
    missionId: string,
    agentId: string,
  ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    const state = this.deps.store.get(missionId);
    if (!state) return { ok: false, status: 404, error: "mission not found" };
    const agent = state.agents.get(agentId);
    if (!agent) return { ok: false, status: 404, error: "agent not found" };
    if (agent.kind !== "specialist") {
      return { ok: false, status: 409, error: "only specialist agents can be fired" };
    }
    const inbound = this.inboundDelegation(state, agentId);
    if (!inbound || inbound.status === "revoked" || inbound.status === "revoking") {
      return {
        ok: false,
        status: 409,
        error: "agent has no active delegation to revoke",
      };
    }
    await this.revokeDelegation(state, inbound);
    return { ok: true };
  }

  /**
   * The mission's final artifact. The Manager (the ReasoningPort brain) COMPOSES
   * it from its specialists' deliverables (the SINK nodes' outputs) — the same
   * recursive `composeDeliverable` each agent used — plus the work products it
   * bought (provenance). Its shape follows the goal: a report (text blocks), a
   * comic (image-panel blocks), … An image block carries the capabilityId of the
   * generated image it renders, so it resolves through that capability's payment
   * tx to the on-chain settle.
   *
   * Resilient by design: a composition failure (e.g. a Venice flake) publishes
   * `report.failed` and lets the mission continue to dissolve — the receipts
   * remain even if the artifact doesn't.
   */
  private async composeFinalArtifact(
    state: MissionState,
    manager: Agent,
    topOutputs: NodeOutput[],
  ): Promise<void> {
    // Inputs = the specialists' composed deliverables (sinks of the org graph).
    // Sources = the work products the Manager itself bought (provenance + the
    // x402 economy); the deliverables' image blocks already cite the original
    // image capabilities (owned by the illustrator), which resolve in the snapshot.
    const inputs: DeliverableInput[] = topOutputs.map((o) => ({
      fromRole: o.role,
      objective: o.objective,
      deliverable: o.deliverable,
    }));
    const sources = this.agentSources(state, manager.id);
    if (inputs.length === 0 && sources.length === 0) return; // nothing was produced

    this.publish(state, "report.synthesizing", { agentId: manager.id });
    try {
      const composed = await this.deps.ports.reasoning.composeDeliverable({
        goal: state.mission.goal,
        role: manager.role,
        objective: "Compose the mission's final artifact for the user.",
        sources,
        inputs,
      });
      const report: MissionReport = {
        ...composed,
        missionId: state.mission.id,
        authorAgentId: manager.id,
        createdAt: this.deps.clock.now(),
      };
      state.report = report;
      this.publish(state, "report.completed", report);
    } catch (err) {
      console.warn("[engine] final artifact composition failed (mission continues):", err);
      this.publish(state, "report.failed", {
        agentId: manager.id,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Revoke every delegation (newest first) and fade its agents. */
  private async dissolve(state: MissionState): Promise<void> {
    const { clock } = this.deps;
    const delegations = [...state.delegations.values()].reverse();

    for (const delegation of delegations) {
      if (delegation.status === "revoked") continue;
      await this.revokeDelegation(state, delegation);
      await clock.sleep(250);
    }
  }

  /**
   * Tear one delegation down (used by both dissolution and a mid-mission
   * firing): real off-chain teardown via the DelegationPort, with the edge and
   * agent held `revoking` while the receipt is in flight.
   */
  private async revokeDelegation(
    state: MissionState,
    delegation: Delegation,
  ): Promise<void> {
    this.updateDelegation(state, delegation.id, { status: "revoking" });
    this.updateAgent(state, delegation.toAgentId, { status: "revoking" });

    const receipt = await this.deps.ports.delegation.revoke({
      missionId: state.mission.id,
      delegation,
    });

    // Revocation in-flight: edge + agent stay `revoking` until the tx confirms.
    const tx = this.submitTx(state, receipt);
    await this.confirmTx(state, tx.id, receipt);

    this.updateDelegation(state, delegation.id, {
      status: "revoked",
      revocationTxId: tx.id,
    });
    this.publish(state, "delegation.revoked", { delegationId: delegation.id });

    this.updateAgent(state, delegation.toAgentId, { status: "revoked" });
    this.publish(state, "agent.revoked", { agentId: delegation.toAgentId });
  }

  // ─── Agent + delegation creation ────────────────────────────────────────────

  /** Create a child agent: mint its identity, then delegate authority to it. */
  private async createAgent(
    state: MissionState,
    opts: {
      parent: Agent;
      kind: AgentKind;
      role: string;
      budgetCap: TokenAmount;
      caveats: Caveat[];
      /** Use ERC-7710 redelegation (child of an agent) vs. a fresh delegation. */
      redelegate?: boolean;
      /** Reuse this identity (Option A pre-mint) instead of minting a new one. */
      identity?: AgentIdentity;
    },
  ): Promise<Agent> {
    const { ports } = this.deps;

    const identity = opts.identity ?? (await ports.identity.createAgentIdentity());
    const agent = this.addAgent(state, {
      kind: opts.kind,
      role: opts.role,
      status: "spawning",
      address: identity.address,
      parentId: opts.parent.id,
      budget: makeBudget(opts.budgetCap),
    });

    const params = {
      missionId: state.mission.id,
      fromAddress: requireAddress(opts.parent),
      toAddress: identity.address,
      budgetCap: opts.budgetCap,
      caveats: opts.caveats,
    };
    const receipt = opts.redelegate
      ? await ports.delegation.redelegate(params)
      : await ports.delegation.delegate(params);

    // Relay in-flight: the delegation edge is `pending` and the agent stays
    // `spawning` until the creation tx confirms on-chain.
    const tx = this.submitTx(state, receipt.tx);
    const delegation = this.addDelegation(state, {
      fromAgentId: opts.parent.id,
      toAgentId: agent.id,
      budgetCap: opts.budgetCap,
      caveats: opts.caveats,
      delegationRef: receipt.delegationRef,
      creationTxId: tx.id,
    });

    await this.confirmTx(state, tx.id, receipt.tx);
    this.updateDelegation(state, delegation.id, { status: "active" });
    this.updateAgent(state, agent.id, { status: "working" });
    return state.agents.get(agent.id)!;
  }

  /** The agent's inbound delegation — the authority it buys/redelegates under. */
  private inboundDelegation(
    state: MissionState,
    agentId: string,
  ): Delegation | undefined {
    return [...state.delegations.values()].find((d) => d.toAgentId === agentId);
  }

  /** True once the agent's inbound delegation is being / has been torn down. */
  private authorityRevoked(state: MissionState, agentId: string): boolean {
    const inbound = this.inboundDelegation(state, agentId);
    return !inbound || inbound.status === "revoked" || inbound.status === "revoking";
  }

  /** Record a refused purchase: a `failed` capability carrying WHY (no charge). */
  private failCapability(
    state: MissionState,
    agent: Agent,
    action: { name: string; endpoint: string; price: TokenAmount; sellerAgentId?: string },
    failure: CapabilityFailure,
  ): void {
    const failed: Capability = {
      id: this.deps.ids.next("cap"),
      missionId: state.mission.id,
      ownerAgentId: agent.id,
      name: action.name,
      endpoint: action.endpoint,
      sellerAgentId: action.sellerAgentId ?? null,
      price: action.price,
      status: "failed",
      failure,
      paymentTxId: null,
      createdAt: this.deps.clock.now(),
    };
    state.capabilities.set(failed.id, failed);
    this.publish(state, "capability.failed", failed);
    console.warn(`[engine] purchase blocked (${failure.code}): ${failure.detail}`);
  }

  /**
   * Buy a capability via x402 and charge it against the agent's budget.
   * `sellerAgentId` marks an inter-agent purchase (a peer's listed work
   * product) — the same payment path, but the settle pays the selling agent.
   */
  private async buyCapability(
    state: MissionState,
    agent: Agent,
    action: { name: string; endpoint: string; price: TokenAmount; sellerAgentId?: string },
  ): Promise<Capability | null> {
    const { ports, clock, ids } = this.deps;
    const now = clock.now();
    const buyer = state.agents.get(agent.id)!;
    const inbound = this.inboundDelegation(state, agent.id);

    // Authority check. A revoked (fired/dissolved) agent's signed ERC-7710
    // grant was discarded by the DelegationPort, so the real PaymentPort could
    // not even build a redemption for it — there is nothing left to present to
    // the facilitator. Refuse before attempting the purchase.
    if (this.authorityRevoked(state, agent.id)) {
      this.failCapability(state, agent, action, {
        code: "authority-revoked",
        detail:
          `${buyer.role}'s delegated authority was revoked — the signed ERC-7710 ` +
          `grant was discarded and can no longer be presented for x402 redemption`,
        delegationId: inbound?.id ?? null,
        caveat: null,
      });
      return null;
    }

    // Budget-ceiling guardrail. The agent's delegated authority carries an
    // ERC-7710 budget-cap caveat (encoded on-chain as an ERC-20 transfer-amount
    // scope), so an x402 payment that would exceed its remaining budget is
    // rejected on-chain and never settles — a runaway agent cannot overspend
    // the root grant. Enforce it here before attempting the purchase: record
    // the capability as `failed` carrying the caveat that bounds the spend,
    // charge nothing, and keep the mission running.
    if (BigInt(action.price) > BigInt(buyer.budget.remaining)) {
      this.failCapability(state, agent, action, {
        code: "budget-cap-exceeded",
        detail:
          `${buyer.role} attempted to spend ${action.price} with only ` +
          `${buyer.budget.remaining} of its delegated budget remaining — blocked ` +
          `by the delegation's budget-cap caveat (the on-chain ERC-20 ` +
          `transfer-amount ceiling), not by an app-level preference`,
        delegationId: inbound?.id ?? null,
        caveat: inbound?.caveats.find((c) => c.type === "budget-cap") ?? null,
      });
      return null;
    }

    const cap: Capability = {
      id: ids.next("cap"),
      missionId: state.mission.id,
      ownerAgentId: agent.id,
      name: action.name,
      endpoint: action.endpoint,
      sellerAgentId: action.sellerAgentId ?? null,
      price: action.price,
      status: "purchasing",
      failure: null,
      paymentTxId: null,
      createdAt: now,
    };
    state.capabilities.set(cap.id, cap);
    this.publish(state, "capability.purchasing", cap);

    const receipt = await ports.payment.purchaseCapability({
      missionId: state.mission.id,
      buyerAddress: requireAddress(agent),
      name: action.name,
      endpoint: action.endpoint,
      maxPrice: action.price,
    });

    // The capability stays `purchasing` while the x402 payment is in-flight,
    // flipping to `acquired` only once the payment tx confirms.
    const tx = this.submitTx(state, receipt.tx);
    await this.confirmTx(state, tx.id, receipt.tx);

    const acquired: Capability = {
      ...cap,
      price: receipt.price,
      status: "acquired",
      paymentTxId: tx.id,
      // Surface a Venice image's data URL on the capability so the report can
      // render it (the rest of the payload stays engine-internal, below).
      imageDataUrl: extractImageDataUrl(receipt.data),
    };
    state.capabilities.set(cap.id, acquired);
    // Retain the purchased payload — it becomes a cited source when the Manager
    // synthesizes the mission report.
    state.capabilityData.set(cap.id, receipt.data);
    this.publish(state, "capability.acquired", acquired);

    // Account the spend against the buyer's delegated budget.
    const current = state.agents.get(agent.id)!;
    const newSpent = (BigInt(current.budget.spent) + BigInt(receipt.price)).toString();
    this.updateAgent(state, agent.id, {
      budget: makeBudget(current.budget.allocated, newSpent),
      capabilityIds: [...current.capabilityIds, cap.id],
    });
    this.publish(state, "budget.spent", {
      agentId: agent.id,
      amount: receipt.price,
      reason: `x402: ${action.name}`,
    });
    return acquired;
  }

  // ─── Store + event helpers (keep persistence and stream in lockstep) ─────────

  private addAgent(
    state: MissionState,
    partial: Omit<Agent, "id" | "missionId" | "capabilityIds" | "createdAt" | "updatedAt">,
  ): Agent {
    const now = this.deps.clock.now();
    const agent: Agent = {
      ...partial,
      id: this.deps.ids.next("agent"),
      missionId: state.mission.id,
      capabilityIds: [],
      createdAt: now,
      updatedAt: now,
    };
    state.agents.set(agent.id, agent);
    this.publish(state, "agent.spawned", agent);
    return agent;
  }

  private updateAgent(
    state: MissionState,
    agentId: string,
    patch: Partial<Agent>,
  ): void {
    const existing = state.agents.get(agentId);
    if (!existing) return;
    const updated: Agent = { ...existing, ...patch, updatedAt: this.deps.clock.now() };
    state.agents.set(agentId, updated);
    this.publish(state, "agent.updated", updated);
  }

  private addDelegation(
    state: MissionState,
    partial: Pick<
      Delegation,
      | "fromAgentId"
      | "toAgentId"
      | "budgetCap"
      | "caveats"
      | "delegationRef"
      | "creationTxId"
    >,
  ): Delegation {
    const now = this.deps.clock.now();
    const delegation: Delegation = {
      ...partial,
      id: this.deps.ids.next("del"),
      missionId: state.mission.id,
      // Born in-flight (relay submitted, awaiting confirmation); the caller
      // flips it to `active` once its creation tx confirms.
      status: "pending",
      revocationTxId: null,
      createdAt: now,
      updatedAt: now,
    };
    state.delegations.set(delegation.id, delegation);
    this.publish(state, "delegation.created", delegation);
    return delegation;
  }

  private updateDelegation(
    state: MissionState,
    delegationId: string,
    patch: Partial<Delegation>,
  ): void {
    const existing = state.delegations.get(delegationId);
    if (!existing) return;
    const updated: Delegation = {
      ...existing,
      ...patch,
      updatedAt: this.deps.clock.now(),
    };
    state.delegations.set(delegationId, updated);
    this.publish(state, "delegation.updated", updated);
  }

  /** Record a runtime peer-request edge as `requested` (it appears in the graph). */
  private addCollaboration(
    state: MissionState,
    partial: Pick<Collaboration, "fromAgentId" | "toAgentId" | "ask">,
  ): Collaboration {
    const now = this.deps.clock.now();
    const collaboration: Collaboration = {
      ...partial,
      id: this.deps.ids.next("collab"),
      missionId: state.mission.id,
      status: "requested",
      capabilityId: null,
      declineReason: null,
      createdAt: now,
      updatedAt: now,
    };
    state.collaborations.set(collaboration.id, collaboration);
    this.publish(state, "collaboration.requested", collaboration);
    return collaboration;
  }

  /** Resolve a peer-request edge — `fulfilled` (peer paid) or `declined`. */
  private resolveCollaboration(
    state: MissionState,
    collaborationId: string,
    patch: { status: "fulfilled" | "declined"; capabilityId?: string; declineReason?: string },
  ): void {
    const existing = state.collaborations.get(collaborationId);
    if (!existing) return;
    const updated: Collaboration = {
      ...existing,
      status: patch.status,
      capabilityId: patch.capabilityId ?? existing.capabilityId,
      declineReason: patch.declineReason ?? existing.declineReason,
      updatedAt: this.deps.clock.now(),
    };
    state.collaborations.set(collaborationId, updated);
    this.publish(state, "collaboration.resolved", updated);
  }

  private recordTx(state: MissionState, receipt: TxReceipt): Transaction {
    const now = this.deps.clock.now();
    const tx: Transaction = {
      id: this.deps.ids.next("tx"),
      missionId: state.mission.id,
      kind: receipt.kind,
      status: receipt.status,
      hash: receipt.hash,
      explorerUrl: receipt.explorerUrl,
      mocked: receipt.mocked,
      createdAt: now,
      updatedAt: now,
    };
    state.transactions.set(tx.id, tx);
    this.publish(state, "transaction.updated", tx);
    return tx;
  }

  /**
   * Record a freshly-relayed tx as in-flight: `submitted`, no hash yet (the hash
   * lands on confirmation). The relay's final status/hash from `receipt` are
   * applied later by {@link confirmTx}.
   */
  private submitTx(state: MissionState, receipt: TxReceipt): Transaction {
    return this.recordTx(state, { ...receipt, status: "submitted", hash: null });
  }

  /** Settle an in-flight tx after the relay beat, applying the receipt's result. */
  private async confirmTx(
    state: MissionState,
    txId: string,
    receipt: TxReceipt,
  ): Promise<void> {
    await this.deps.clock.sleep(CONFIRM_MS);
    this.updateTx(state, txId, {
      status: receipt.status,
      hash: receipt.hash,
      explorerUrl: receipt.explorerUrl,
    });
  }

  private updateTx(
    state: MissionState,
    txId: string,
    patch: Partial<Transaction>,
  ): void {
    const existing = state.transactions.get(txId);
    if (!existing) return;
    const updated: Transaction = {
      ...existing,
      ...patch,
      updatedAt: this.deps.clock.now(),
    };
    state.transactions.set(txId, updated);
    this.publish(state, "transaction.updated", updated);
  }

  private setMissionStatus(state: MissionState, status: MissionStatus): void {
    const mission: Mission = {
      ...state.mission,
      status,
      updatedAt: this.deps.clock.now(),
    };
    state.mission = mission;
    this.publish(state, "mission.updated", mission);
  }

  /**
   * Publish a typed authority event. The cast bridges the per-type payload to
   * the event union — `type` and `payload` are correlated by the generic, so
   * call sites stay fully type-checked.
   */
  private publish<T extends AuthorityEvent["type"]>(
    state: MissionState,
    type: T,
    payload: Extract<AuthorityEvent, { type: T }>["payload"],
  ): void {
    this.deps.events.publish({
      type,
      missionId: state.mission.id,
      at: this.deps.clock.now(),
      payload,
    } as Omit<AuthorityEvent, "seq">);
  }
}
