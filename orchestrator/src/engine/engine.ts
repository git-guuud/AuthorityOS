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
  Caveat,
  Delegation,
  Mission,
  MissionReport,
  MissionStatus,
  TokenAmount,
  Transaction,
} from "@authorityos/shared";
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

    // Each agent executes its action plan; spawned sub-agents join the queue.
    while (work.length > 0) {
      const { agent, objective } = work.shift()!;
      const spawned = await this.runAgentActions(state, agent, objective);
      work.push(...spawned);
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
   * Run one agent's reasoning-decided actions. Returns any sub-agents it spawned
   * (so the caller can run their action plans too).
   */
  private async runAgentActions(
    state: MissionState,
    agent: Agent,
    objective: string,
  ): Promise<Array<{ agent: Agent; objective: string }>> {
    const { ports, clock } = this.deps;
    const spawned: Array<{ agent: Agent; objective: string }> = [];

    const actions = await ports.reasoning.planAgentActions({
      agentRole: agent.role,
      objective,
      budget: agent.budget,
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
          this.updateAgent(state, agent.id, { status: "idle" });
          break;
      }
      await clock.sleep(300);
    }

    return spawned;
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
    const sources: ReportSource[] = [...state.capabilities.values()]
      .filter((c) => c.status === "acquired" && state.capabilityData.has(c.id))
      .map((c) => ({
        capabilityId: c.id,
        name: c.name,
        buyerRole: state.agents.get(c.ownerAgentId)?.role ?? "Unknown Agent",
        data: state.capabilityData.get(c.id),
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
    const { ports, clock } = this.deps;
    const delegations = [...state.delegations.values()].reverse();

    for (const delegation of delegations) {
      if (delegation.status === "revoked") continue;

      this.updateDelegation(state, delegation.id, { status: "revoking" });
      this.updateAgent(state, delegation.toAgentId, { status: "revoking" });

      const receipt = await ports.delegation.revoke({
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

      await clock.sleep(250);
    }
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

  /** Buy a capability via x402 and charge it against the agent's budget. */
  private async buyCapability(
    state: MissionState,
    agent: Agent,
    action: { name: string; endpoint: string; price: TokenAmount },
  ): Promise<void> {
    const { ports, clock, ids } = this.deps;
    const now = clock.now();

    // Budget-ceiling guardrail. The agent's delegated authority carries an
    // ERC-7710 budget-cap caveat, so an x402 payment that would exceed its
    // remaining budget is rejected on-chain and never settles — a runaway agent
    // cannot overspend the root grant. Enforce it here before attempting the
    // purchase: record the capability as `failed`, charge nothing, and keep the
    // mission running (the agent simply doesn't get this capability).
    const buyer = state.agents.get(agent.id)!;
    if (BigInt(action.price) > BigInt(buyer.budget.remaining)) {
      const failed: Capability = {
        id: ids.next("cap"),
        missionId: state.mission.id,
        ownerAgentId: agent.id,
        name: action.name,
        endpoint: action.endpoint,
        price: action.price,
        status: "failed",
        paymentTxId: null,
        createdAt: now,
      };
      state.capabilities.set(failed.id, failed);
      this.publish(state, "capability.failed", failed);
      console.warn(
        `[engine] budget ceiling: ${buyer.role} cannot afford "${action.name}" ` +
          `(price ${action.price} > remaining ${buyer.budget.remaining}); purchase blocked`,
      );
      return;
    }

    const cap: Capability = {
      id: ids.next("cap"),
      missionId: state.mission.id,
      ownerAgentId: agent.id,
      name: action.name,
      endpoint: action.endpoint,
      price: action.price,
      status: "purchasing",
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
