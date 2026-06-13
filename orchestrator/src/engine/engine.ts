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
  Delegation,
  Mission,
  MissionReport,
  MissionStatus,
  TokenAmount,
  Transaction,
} from "@authorityos/shared";
import { compactSourceData } from "../adapters/reasoning/core.js";
import type { MissionState, Store } from "../store.js";
import type {
  AgentIdentity,
  Clock,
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
const ROGUE_RETRY_NAME = "CoinGecko market data";

/**
 * Flat marketplace price each specialist's work product lists at ($0.10 USDC).
 * Deliberately small: the inter-agent economy's point is the mechanism (a real
 * x402 settle between agents, bounded by the buyer's delegated cap), not the
 * amounts.
 */
const WORK_PRODUCT_PRICE: TokenAmount = "100000";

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

    // Manager Agent designs the institution.
    const plan = await ports.reasoning.planOrg({
      goal: mission.goal,
      budget: mission.budget,
    });
    const manager = await this.createAgent(state, {
      parent: root,
      kind: "manager",
      role: "Manager Agent",
      budgetCap: plan.managerBudget,
      caveats: [
        {
          type: "budget-cap",
          description: "Total mission budget",
          value: plan.managerBudget,
        },
      ],
      // Option A: the browser pre-minted the Manager SA so it could be the
      // delegate of the root → Manager delegation it signed. Reuse that exact
      // identity (don't mint a second one) so the signed delegation matches.
      identity: opts.managerIdentity,
    });

    await clock.sleep(400);
    this.setMissionStatus(state, "executing");

    // Manager delegates to the planned specialists.
    const work: Array<{ agent: Agent; objective: string }> = [];
    for (const spec of plan.specialists) {
      const agent = await this.createAgent(state, {
        parent: manager,
        kind: "specialist",
        role: spec.role,
        budgetCap: spec.budget,
        caveats: [
          { type: "budget-cap", description: `${spec.role} budget`, value: spec.budget },
        ],
      });
      work.push({ agent, objective: spec.objective });
      await clock.sleep(300);
    }

    // Rogue beat: the LAST planned specialist is the designated rogue (capture
    // its id now — the work queue is consumed below).
    const rogueAgentId = opts.rogueBeat ? work.at(-1)?.agent.id : undefined;

    // Each agent executes its action plan; spawned sub-agents join the queue.
    // Finished workers are retained — their summaries become the work products
    // they sell in the trade phase below.
    const completed: Array<{ agent: Agent; objective: string; summary: string }> = [];
    while (work.length > 0) {
      const { agent, objective } = work.shift()!;
      const result = await this.runAgentActions(state, agent, objective);
      work.push(...result.spawned);
      completed.push({ agent, objective, summary: result.summary });
    }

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

    // All purchases are in → the Manager writes the mission's actual artifact
    // (a research report citing the purchased payloads as sources).
    await this.synthesizeReport(state, manager);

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
   * Run one agent's reasoning-decided actions. Returns any sub-agents it
   * spawned (so the caller can run their action plans too) plus the agent's
   * closing summary — the findings it later sells as its work product.
   */
  private async runAgentActions(
    state: MissionState,
    agent: Agent,
    objective: string,
  ): Promise<{
    spawned: Array<{ agent: Agent; objective: string }>;
    summary: string;
  }> {
    const { ports, clock } = this.deps;
    const spawned: Array<{ agent: Agent; objective: string }> = [];
    let summary = "";

    const actions = await ports.reasoning.planAgentActions({
      agentRole: agent.role,
      objective,
      budget: agent.budget,
      missionGoal: state.mission.goal,
    });

    for (const action of actions) {
      switch (action.type) {
        case "buy-capability":
          await this.buyCapability(state, agent, action);
          break;

        case "spawn-subagent": {
          if (state.agents.size >= MAX_AGENTS) {
            console.warn(`[engine] MAX_AGENTS reached; skipping ${action.role}`);
            break;
          }
          // A fired agent cannot redelegate: its own grant is gone, so a child
          // delegation would no longer be a subset of anything it holds.
          if (this.authorityRevoked(state, agent.id)) {
            console.warn(
              `[engine] ${agent.role} was revoked mid-mission; skipping spawn of ${action.role}`,
            );
            break;
          }
          const sub = await this.createAgent(state, {
            parent: agent,
            kind: "specialist",
            role: action.role,
            budgetCap: action.budget,
            caveats: [
              {
                type: "budget-cap",
                description: `${action.role} budget`,
                value: action.budget,
              },
            ],
            redelegate: true, // subset of the agent's own authority
          });
          spawned.push({ agent: sub, objective: action.objective });
          break;
        }

        case "report-done":
          summary = action.summary;
          this.updateAgent(state, agent.id, { status: "idle" });
          break;
      }
      await clock.sleep(300);
    }

    return { spawned, summary };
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
    workers: Array<{ agent: Agent; objective: string; summary: string }>,
  ): Promise<void> {
    const { ports, clock } = this.deps;

    for (const { agent, objective, summary } of workers) {
      const seller = state.agents.get(agent.id);
      // A fired (revoked) agent doesn't get paid — its authority is gone.
      if (!seller || this.authorityRevoked(state, seller.id)) continue;

      const name = `${seller.role} — findings`;
      // The work product: the specialist's own findings, plus the purchased
      // payloads they were built from (with their capability ids, so even the
      // resold data keeps its provenance).
      const content = {
        product: name,
        seller: seller.role,
        objective,
        findings: summary,
        purchasedSources: seller.capabilityIds
          .map((id) => state.capabilities.get(id))
          .filter((c): c is Capability => !!c && c.status === "acquired")
          .map((c) => ({
            capabilityId: c.id,
            name: c.name,
            // Compact the resold payload (same shrink as report synthesis): raw
            // CoinGecko bodies are large enough that several would exceed the
            // marketplace's request-body limit (HTTP 413) — the citable numbers
            // and provenance survive.
            data: compactSourceData(state.capabilityData.get(c.id) ?? null),
          })),
      };

      try {
        const listing = await ports.payment.listWorkProduct({
          missionId: state.mission.id,
          sellerAddress: requireAddress(seller),
          name,
          description: `Work product sold by the ${seller.role}: ${objective}`,
          price: WORK_PRODUCT_PRICE,
          content,
        });
        this.publish(state, "product.listed", {
          agentId: seller.id,
          name,
          price: listing.price,
          endpoint: listing.endpoint,
        });
        await clock.sleep(300);

        // The Manager buys it — a real x402 settle between agents.
        await this.buyCapability(state, manager, {
          name,
          endpoint: listing.endpoint,
          price: listing.price,
          sellerAgentId: seller.id,
        });
      } catch (err) {
        console.warn(
          `[engine] work-product trade failed for ${seller.role} (mission continues):`,
          err,
        );
      }
      await clock.sleep(300);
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
   * Report synthesis — the mission's artifact. The Manager (the ReasoningPort
   * brain) writes the research report from the payloads the institution actually
   * purchased; each section cites the capability ids its claims came from, so a
   * claim resolves through the capability's payment tx to the on-chain settle.
   *
   * Resilient by design: a synthesis failure (e.g. a Venice flake) publishes
   * `report.failed` and lets the mission continue to dissolve — the receipts
   * remain even if the artifact doesn't.
   */
  private async synthesizeReport(
    state: MissionState,
    manager: Agent,
  ): Promise<void> {
    // Sources = every acquired capability whose purchased payload we retained.
    // Raw external buys contribute their data; peer-bought work products
    // contribute only the specialist's findings (their embedded raw payloads are
    // already here as their own sources — see {@link reportSourceData}).
    const sources: ReportSource[] = [...state.capabilities.values()]
      .filter((c) => c.status === "acquired" && state.capabilityData.has(c.id))
      .map((c) => ({
        capabilityId: c.id,
        name: c.name,
        buyerRole: state.agents.get(c.ownerAgentId)?.role ?? "Unknown Agent",
        data: reportSourceData(c, state.capabilityData.get(c.id)),
      }));
    if (sources.length === 0) return; // nothing was bought — no report to write

    this.publish(state, "report.synthesizing", { agentId: manager.id });
    try {
      const synthesized = await this.deps.ports.reasoning.synthesizeReport({
        goal: state.mission.goal,
        sources,
      });
      const report: MissionReport = {
        ...synthesized,
        missionId: state.mission.id,
        authorAgentId: manager.id,
        createdAt: this.deps.clock.now(),
      };
      state.report = report;
      this.publish(state, "report.completed", report);
    } catch (err) {
      console.warn("[engine] report synthesis failed (mission continues):", err);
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
  ): Promise<void> {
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
      return;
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
      return;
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
