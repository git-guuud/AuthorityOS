"use client";

import { useEffect, useState } from "react";
import type { AuthorityEvent } from "@authorityos/shared";
import { fetchMissionEvents, ORCHESTRATOR_URL } from "./orchestrator";

/**
 * The append-only authority timeline for a mission: the ordered record of every
 * authority event (delegated → bought → redelegated → spent → revoked →
 * dissolved). Unlike the graph — which *folds* the stream into current state and
 * empties on dissolution — the timeline keeps every event, so it remains the
 * full history after the institution dissolves.
 */

/**
 * Merge one event into the ordered log, deduped by `seq` (per-mission monotonic
 * & unique). Idempotent: re-applying a seq already present is a no-op, so the
 * seed log and the live stream can overlap freely. Kept pure for testing.
 */
export function mergeTimelineEvent(
  events: AuthorityEvent[],
  event: AuthorityEvent,
): AuthorityEvent[] {
  if (events.some((e) => e.seq === event.seq)) return events;
  // Insert keeping ascending seq order (live frames usually append at the end).
  const next = [...events, event];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

/** Merge many events (e.g. the seed log) into the ordered, deduped log. */
export function mergeTimelineEvents(
  events: AuthorityEvent[],
  incoming: AuthorityEvent[],
): AuthorityEvent[] {
  let next = events;
  for (const e of incoming) next = mergeTimelineEvent(next, e);
  return next;
}

/** Every authority event type — the SSE listeners the timeline subscribes to. */
const EVENT_TYPES: AuthorityEvent["type"][] = [
  "mission.created",
  "mission.updated",
  "agent.spawned",
  "agent.updated",
  "agent.revoked",
  "delegation.created",
  "delegation.updated",
  "delegation.revoked",
  "capability.purchasing",
  "capability.acquired",
  "capability.failed",
  "product.listed",
  "budget.spent",
  "report.synthesizing",
  "report.completed",
  "report.failed",
  "transaction.updated",
];

/**
 * Live, ordered authority timeline for a single mission. Mirrors the graph
 * hook's scoping/seed pattern: filters the SSE stream to `missionId`, seeds from
 * `GET /missions/:id/events` before folding live frames, buffers frames until
 * the seed lands, and resets cleanly when `missionId` changes. Dedup-by-seq
 * makes seed/live overlap harmless.
 */
export function useMissionTimeline(missionId?: string): AuthorityEvent[] {
  const [events, setEvents] = useState<AuthorityEvent[]>([]);

  useEffect(() => {
    setEvents([]);
    if (!missionId) return;

    let cancelled = false;
    let seeded = false;
    const buffer: AuthorityEvent[] = [];

    const url = new URL(`${ORCHESTRATOR_URL}/events`);
    url.searchParams.set("missionId", missionId);
    const es = new EventSource(url.toString());

    const onMessage = (e: MessageEvent) => {
      try {
        const event = JSON.parse(e.data) as AuthorityEvent;
        if (!seeded) {
          buffer.push(event);
          return;
        }
        setEvents((prev) => mergeTimelineEvent(prev, event));
      } catch {
        // ignore malformed frame
      }
    };
    for (const t of EVENT_TYPES) es.addEventListener(t, onMessage);

    fetchMissionEvents(missionId)
      .catch(() => null)
      .then((log) => {
        if (cancelled) return;
        setEvents((prev) => mergeTimelineEvents(mergeTimelineEvents(prev, log ?? []), buffer));
        buffer.length = 0;
        seeded = true;
      });

    return () => {
      cancelled = true;
      for (const t of EVENT_TYPES) es.removeEventListener(t, onMessage);
      es.close();
    };
  }, [missionId]);

  return events;
}
