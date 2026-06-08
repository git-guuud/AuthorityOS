import type { AuthorityEvent } from "@authorityos/shared";

type Listener = (event: AuthorityEvent) => void;

/**
 * In-process pub/sub for authority events. The HTTP layer subscribes per SSE
 * connection; the orchestration layer publishes. Per-mission sequence numbers
 * are assigned here so every subscriber sees a consistent, gap-detectable order.
 *
 * NOTE: in-memory only — fine for the demo (single process). Swap for a durable
 * log if we ever need multi-process replay. See TODO.md Day 2.
 */
export class EventBus {
  private listeners = new Set<Listener>();
  private seqByMission = new Map<string, number>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Stamp the next per-mission seq, then fan out to all subscribers. */
  publish(event: Omit<AuthorityEvent, "seq">): AuthorityEvent {
    const next = (this.seqByMission.get(event.missionId) ?? 0) + 1;
    this.seqByMission.set(event.missionId, next);
    const stamped = { ...event, seq: next } as AuthorityEvent;
    for (const listener of this.listeners) {
      try {
        listener(stamped);
      } catch (err) {
        // A bad subscriber must never break publication for the others.
        console.error("[eventBus] listener threw:", err);
      }
    }
    return stamped;
  }
}

export const eventBus = new EventBus();
