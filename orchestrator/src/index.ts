import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import type { Mission } from "@authorityos/shared";
import { eventBus } from "./eventBus.js";

// Load secrets so the real adapters (e.g. the Venice ReasoningPort) see their
// keys. orchestrator/.env takes precedence; repo-root .env (the spikes' source
// of truth) fills any gaps. dotenv never overrides already-set process env vars.
const _envDir = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(_envDir, "../.env") });
config({ path: resolve(_envDir, "../../.env") });
import type { AgentIdentity } from "./ports/index.js";
import { store } from "./store.js";
import { createPorts, isRootDelegationSink } from "./adapters/index.js";
import {
  capabilityEndpoint,
  defaultCapabilitiesBaseUrl,
} from "./adapters/reasoning/index.js";
import { OrchestrationEngine, SequentialIds, SystemClock } from "./engine/index.js";
import type { RunMissionOptions } from "./engine/index.js";

const PORT = Number(process.env.ORCHESTRATOR_PORT ?? 4000);
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 84532);
const PAYMENT_TOKEN_ADDRESS = process.env.PAYMENT_TOKEN_ADDRESS ?? "";

/**
 * Single-hop x402 settle proof (STATUS.md step 3). When SINGLE_HOP_PROOF=1 the
 * engine collapses every mission to root → Manager → one buy → dissolve, with the
 * Manager as the sole buyer, so the redemption chain is exactly the browser-granted
 * ERC-7715 root permission (the account model the facilitator accepts). The Manager
 * buys one Venice gateway reasoning call ($0.05). Off by default — the normal
 * multi-agent lifecycle is unchanged.
 */
const SINGLE_HOP_PROOF = process.env.SINGLE_HOP_PROOF === "1";
const PROOF_CAPABILITY_NAME = "Venice reasoning";
const PROOF_PROMPT = "Summarize the current state of autonomous AI agents in one paragraph.";
function singleHopProofOptions(): Pick<RunMissionOptions, "singleHopProof"> {
  if (!SINGLE_HOP_PROOF) return {};
  return {
    singleHopProof: {
      name: PROOF_CAPABILITY_NAME,
      endpoint: capabilityEndpoint(defaultCapabilitiesBaseUrl(), PROOF_PROMPT),
      price: "50000", // $0.05 USDC (6dp) — the gateway's reasoning per-call price
    },
  };
}

/**
 * Rogue-agent containment beat (TODO Task 3). When ROGUE_BEAT=1, after the
 * normal work drains the last planned specialist attempts an over-cap purchase
 * (blocked by the budget-cap caveat) and then waits ~45 s to be fired via
 * `POST /missions/:id/agents/:agentId/fire`; once fired, its next in-budget buy
 * fails with `authority-revoked`. Times out harmlessly if nobody fires it.
 * Off by default; ignored on the single-hop proof path (no specialists there).
 */
const ROGUE_BEAT = process.env.ROGUE_BEAT === "1";
function rogueBeatOptions(): Pick<RunMissionOptions, "rogueBeat"> {
  if (!ROGUE_BEAT) return {};
  return {
    rogueBeat: {
      // A real seller URL for honesty — the blocked attempts never fetch it.
      endpoint: capabilityEndpoint(defaultCapabilitiesBaseUrl(), PROOF_PROMPT),
    },
  };
}

// Ports wired via createPorts(): the ReasoningPort is REAL (Venice, when
// VENICE_API_KEY / REASONING_PROVIDER=venice is set); the on-chain ports are
// env-selected (mock vs real ERC-7710 / x402). Built once and shared between
// the engine and the HTTP layer (which needs the IdentityPort to pre-mint the
// Manager and the DelegationPort to ingest the browser-signed root delegation).
const ports = createPorts();
const engine = new OrchestrationEngine({
  store,
  events: eventBus,
  ports,
  clock: new SystemClock(),
  ids: new SequentialIds(),
});

// Option A: when the DelegationPort is real, the ROOT → Manager edge must be
// signed by the user's MetaMask Smart Account in the browser. So mission launch
// is two-phase: POST /missions pre-mints the Manager + returns the delegation to
// sign; the engine run is deferred until POST /missions/:id/root-delegation
// delivers the signature. Missions awaiting that signature park here.
const rootDelegationRequired = isRootDelegationSink(ports.delegation);
interface PendingRun {
  mission: Mission;
  managerIdentity: AgentIdentity;
}
const pendingRuns = new Map<string, PendingRun>();

// Retain every emitted event in its mission's ordered log so the timeline view
// can replay the full authority history (and a reloaded client can rebuild it).
// Registered once at startup, before any mission is created. See store.appendEvent.
eventBus.subscribe((event) => store.appendEvent(event));

const app = express();
app.use(cors());
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "authorityos-orchestrator" });
});

/**
 * Launch-time config the web needs before creating a mission. `rootDelegationRequired`
 * tells the UI whether to run the Option A flow (build the user's Smart Account +
 * sign the ROOT → Manager delegation in the browser) vs. the one-call mock path.
 */
app.get("/config", (_req, res) => {
  res.json({
    rootDelegationRequired,
    chainId: CHAIN_ID,
    tokenAddress: PAYMENT_TOKEN_ADDRESS,
  });
});

/** List missions (snapshots without sub-collections). */
app.get("/missions", (_req, res) => {
  res.json(store.list());
});

/** Full snapshot of one mission's authority graph. */
app.get("/missions/:id", (req, res) => {
  const snap = store.snapshot(req.params.id);
  if (!snap) return res.status(404).json({ error: "mission not found" });
  res.json(snap);
});

/**
 * Ordered authority-event log for one mission — the timeline view seeds from
 * this (like the graph seeds from the snapshot) then folds the live SSE stream
 * on top, deduped by `seq`. Survives dissolution, so a reload still shows the
 * full history.
 */
app.get("/missions/:id/events", (req, res) => {
  const events = store.events(req.params.id);
  if (!events) return res.status(404).json({ error: "mission not found" });
  res.json(events);
});

/**
 * Phase 1 of mission launch. Create the mission and pre-mint the Manager agent's
 * identity (so the browser can sign the ROOT → Manager delegation to it).
 *
 *   - MOCK delegation: nothing to sign in the browser — fire the engine now
 *     (`rootDelegation.required: false`), preserving the one-call flow.
 *   - REAL delegation (Option A): defer the engine until the signed root
 *     delegation arrives (`required: true`); return the terms the browser needs
 *     to reconstruct + sign the exact delegation (chain, USDC, cap, Manager).
 */
app.post("/missions", async (req, res) => {
  const { goal, budget, rootAccount } = req.body ?? {};
  if (!goal || !budget || !rootAccount) {
    return res
      .status(400)
      .json({ error: "goal, budget and rootAccount are required" });
  }
  const ts = new Date().toISOString();
  const mission: Mission = {
    id: `mission_${Date.now()}`,
    goal,
    budget: String(budget),
    status: "draft",
    rootAccount,
    createdAt: ts,
    updatedAt: ts,
  };
  store.create(mission);
  eventBus.publish({
    type: "mission.created",
    missionId: mission.id,
    at: ts,
    payload: mission,
  });

  // Pre-mint the Manager identity; the engine reuses it (Option A) rather than
  // minting a second one, so the browser-signed delegation's delegate matches.
  const managerIdentity = await ports.identity.createAgentIdentity();

  const rootDelegation = {
    required: rootDelegationRequired,
    chainId: CHAIN_ID,
    tokenAddress: PAYMENT_TOKEN_ADDRESS,
    // The root grants the Manager the full mission budget (it sub-allocates below).
    budgetCap: mission.budget,
    managerAddress: managerIdentity.address,
  };

  if (rootDelegationRequired) {
    // Park the run until the signed root delegation arrives (phase 2).
    pendingRuns.set(mission.id, { mission, managerIdentity });
  } else {
    // Mock path: fire-and-forget the lifecycle now; progress streams over SSE.
    void engine.runMission(mission, { managerIdentity, ...singleHopProofOptions(), ...rogueBeatOptions() });
  }

  res.status(201).json({ mission, rootDelegation });
});

/**
 * Phase 2 of mission launch (Option A). Accept the browser-granted ROOT → Manager
 * ERC-7715 permission context, ingest it into the real DelegationPort (so that
 * edge is a REAL grant, and `revoke` can later tear it down), then start the
 * engine reusing the pre-minted Manager identity.
 */
app.post("/missions/:id/root-delegation", (req, res) => {
  const pending = pendingRuns.get(req.params.id);
  if (!pending) {
    return res
      .status(404)
      .json({ error: "no mission awaiting a root delegation for this id" });
  }
  if (!isRootDelegationSink(ports.delegation)) {
    return res
      .status(409)
      .json({ error: "delegation provider does not accept signed delegations" });
  }

  const wire = req.body;
  if (
    !wire?.permissionsContext ||
    !wire?.delegationManager ||
    !wire?.delegate ||
    !wire?.delegator
  ) {
    return res.status(400).json({
      error:
        "an ERC-7715 root grant (delegate, delegator, permissionsContext, delegationManager) is required",
    });
  }
  // The permission must grant authority to the Manager we minted, from the root.
  const { mission, managerIdentity } = pending;
  if (wire.delegate.toLowerCase() !== managerIdentity.address.toLowerCase()) {
    return res.status(400).json({ error: "delegate does not match the minted Manager" });
  }
  if (wire.delegator.toLowerCase() !== mission.rootAccount.toLowerCase()) {
    return res.status(400).json({ error: "delegator does not match the mission root account" });
  }

  const { delegationRef } = ports.delegation.ingestSignedRootDelegation(wire);
  pendingRuns.delete(mission.id);

  // Now run the lifecycle, reusing the pre-minted Manager identity; progress
  // streams over SSE (/events).
  void engine.runMission(mission, { managerIdentity, ...singleHopProofOptions(), ...rogueBeatOptions() });

  res.status(202).json({ ok: true, delegationRef });
});

/**
 * Fire an agent mid-mission (the rogue-containment beat's kill switch, but
 * valid on any running specialist). Revokes its inbound delegation NOW via the
 * same real off-chain teardown dissolution uses: the signed ERC-7710 grant is
 * discarded, so the agent's next buy fails with `authority-revoked` while the
 * rest of the institution keeps working.
 */
app.post("/missions/:id/agents/:agentId/fire", async (req, res) => {
  const result = await engine.fireAgent(req.params.id, req.params.agentId);
  if (!result.ok) return res.status(result.status).json({ error: result.error });
  res.status(202).json({ ok: true });
});

/**
 * Server-Sent Events stream of authority events. The web client subscribes here
 * and folds events into the live graph. Optional ?missionId= filters the stream.
 */
app.get("/events", (req, res) => {
  const missionId =
    typeof req.query.missionId === "string" ? req.query.missionId : undefined;

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(": connected\n\n");

  const heartbeat = setInterval(() => res.write(": ping\n\n"), 15000);

  const unsubscribe = eventBus.subscribe((event) => {
    if (missionId && event.missionId !== missionId) return;
    res.write(`event: ${event.type}\n`);
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  });

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
});

app.listen(PORT, () => {
  console.log(`[orchestrator] listening on http://localhost:${PORT}`);
});
