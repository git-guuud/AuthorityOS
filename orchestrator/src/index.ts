import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import type { Mission } from "@authorityos/shared";
import { eventBus } from "./eventBus.js";

// Load secrets so the real adapters (e.g. Claude ReasoningPort) see their keys.
// orchestrator/.env takes precedence; repo-root .env (the spikes' source of
// truth) fills any gaps. dotenv never overrides already-set process env vars.
const _envDir = dirname(fileURLToPath(import.meta.url));
config({ path: resolve(_envDir, "../.env") });
config({ path: resolve(_envDir, "../../.env") });
import { store } from "./store.js";
import { createPorts } from "./adapters/index.js";
import { OrchestrationEngine, SequentialIds, SystemClock } from "./engine/index.js";
import { oneShotWebhookHandler } from "./webhooks/oneshot.js";

const PORT = Number(process.env.ORCHESTRATOR_PORT ?? 4000);

// The orchestration engine, wired via createPorts(): the ReasoningPort is REAL
// (Claude, when ANTHROPIC_API_KEY / REASONING_PROVIDER=claude is set); the
// on-chain ports remain MOCKED until Days 3 & 5. Selection is env-driven, so
// swapping in Venice before the demo never touches this file. See adapters/.
const engine = new OrchestrationEngine({
  store,
  events: eventBus,
  ports: createPorts(),
  clock: new SystemClock(),
  ids: new SequentialIds(),
});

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
 * 1Shot relayer webhook: signed transaction-status updates pushed here (the
 * `destinationUrl` we register per relayed tx). Verifies the Ed25519 signature,
 * correlates to the recorded transaction via `relayerRef`, and emits a
 * `transaction.updated` event so the graph reflects real confirmations. No-op
 * until a real relay sets `relayerRef` (mock txs have none). See webhooks/oneshot.
 */
app.post(
  "/webhooks/1shot",
  oneShotWebhookHandler({
    store,
    events: eventBus,
    publicKeyB64: process.env.ONESHOT_WEBHOOK_PUBLIC_KEY,
  }),
);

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
 * Create a mission and hand it to the orchestration engine. The engine drives
 * the full authority lifecycle through its ports — today those are MOCK adapters
 * (no chain/Venice/x402/1Shot yet); real adapters replace them on Days 3–5.
 */
app.post("/missions", (req, res) => {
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
  // Fire-and-forget the lifecycle; progress streams over SSE (/events).
  void engine.runMission(mission);
  res.status(201).json(mission);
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
