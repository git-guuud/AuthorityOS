import cors from "cors";
import express from "express";
import type { Mission } from "@authorityos/shared";
import { eventBus } from "./eventBus.js";
import { runDemoMission } from "./demoMission.js";
import { store } from "./store.js";

const PORT = Number(process.env.ORCHESTRATOR_PORT ?? 4000);

const app = express();
app.use(cors());
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "authorityos-orchestrator" });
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
 * Create a mission. For the Day 1 scaffold this kicks off a clearly-MOCKED
 * lifecycle (see demoMission.ts). The real Venice/ERC-7710/x402 pipeline
 * replaces runDemoMission in later days.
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
  // Fire-and-forget the (mocked) lifecycle.
  void runDemoMission(mission);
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
