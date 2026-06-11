"use client";

import { useMemo, useState } from "react";
import type { AuthorityEvent } from "@authorityos/shared";

/** Format a smallest-unit token amount (USDC 6dp) as a human USDC string. */
function usdc(amount: string): string {
  return `${(Number(amount) / 1e6).toFixed(2)} USDC`;
}

/** ISO datetime → HH:MM:SS. */
function clockTime(iso: string): string {
  return iso.length >= 19 ? iso.slice(11, 19) : iso;
}

type Tone = "authority" | "spend" | "revoke" | "active" | "muted";

const DOT: Record<Tone, string> = {
  authority: "bg-authority",
  spend: "bg-spend",
  revoke: "bg-revoke",
  active: "bg-active",
  muted: "bg-slate-600",
};

const TEXT: Record<Tone, string> = {
  authority: "text-authority",
  spend: "text-spend",
  revoke: "text-revoke",
  active: "text-active",
  muted: "text-slate-400",
};

interface Row {
  tone: Tone;
  title: string;
  detail?: string;
}

/**
 * Map an event to a timeline row. `roleOf` resolves an agentId to a human role
 * from earlier events in the same log — so the timeline stays self-contained and
 * readable even after the graph has dissolved.
 */
function describe(
  event: AuthorityEvent,
  roleOf: (agentId: string) => string,
): Row {
  switch (event.type) {
    case "mission.created":
      return { tone: "authority", title: "Mission created", detail: event.payload.goal };
    case "mission.updated":
      return { tone: event.payload.status === "failed" ? "revoke" : "muted", title: `Mission ${event.payload.status}` };
    case "agent.spawned":
      return { tone: "authority", title: `Spawned ${event.payload.role}`, detail: `${event.payload.kind} agent` };
    case "agent.updated":
      return { tone: "muted", title: `${event.payload.role} → ${event.payload.status}` };
    case "agent.revoked":
      return { tone: "revoke", title: `Revoked ${roleOf(event.payload.agentId)}` };
    case "delegation.created":
      return {
        tone: "authority",
        title: `Delegated ${roleOf(event.payload.fromAgentId)} → ${roleOf(event.payload.toAgentId)}`,
        detail: `cap ${usdc(event.payload.budgetCap)}`,
      };
    case "delegation.updated":
      return {
        tone: event.payload.status === "active" ? "active" : "muted",
        title: `Delegation ${roleOf(event.payload.fromAgentId)} → ${roleOf(event.payload.toAgentId)} ${event.payload.status}`,
      };
    case "delegation.revoked":
      return { tone: "revoke", title: "Delegation revoked" };
    case "capability.purchasing":
      return { tone: "spend", title: `Buying ${event.payload.name}`, detail: usdc(event.payload.price) };
    case "capability.acquired":
      return event.payload.sellerAgentId
        ? {
            tone: "active",
            title: `Bought ${event.payload.name} from ${roleOf(event.payload.sellerAgentId)}`,
            detail: `${usdc(event.payload.price)} settled to the selling agent`,
          }
        : { tone: "active", title: `Acquired ${event.payload.name}`, detail: usdc(event.payload.price) };
    case "product.listed":
      return {
        tone: "spend",
        title: `${roleOf(event.payload.agentId)} listed ${event.payload.name}`,
        detail: `for sale at ${usdc(event.payload.price)} (x402 marketplace)`,
      };
    case "capability.failed":
      return {
        tone: "revoke",
        title: `Blocked ${event.payload.name}`,
        detail:
          event.payload.failure?.code === "authority-revoked"
            ? "authority revoked — grant discarded"
            : "over the delegation's budget-cap caveat",
      };
    case "budget.spent":
      return { tone: "spend", title: `Spent ${usdc(event.payload.amount)}`, detail: event.payload.reason };
    case "report.synthesizing":
      return { tone: "authority", title: `${roleOf(event.payload.agentId)} writing report`, detail: "synthesizing from purchased data" };
    case "report.completed":
      return { tone: "active", title: "Report completed", detail: event.payload.title };
    case "report.failed":
      return { tone: "revoke", title: "Report synthesis failed", detail: event.payload.reason };
    case "transaction.updated":
      return { tone: event.payload.status === "failed" ? "revoke" : "muted", title: `Tx ${event.payload.kind} ${event.payload.status}` };
  }
}

/** A clearly-labelled link to an on-chain tx, or a mocked badge while stubbed. */
function TxBadge({ event }: { event: AuthorityEvent }) {
  if (event.type !== "transaction.updated") return null;
  const tx = event.payload;
  if (tx.explorerUrl && tx.hash) {
    return (
      <a
        href={tx.explorerUrl}
        target="_blank"
        rel="noreferrer"
        className="ml-2 font-mono text-[10px] text-authority hover:underline"
      >
        {tx.hash.slice(0, 6)}…{tx.hash.slice(-4)} ↗
      </a>
    );
  }
  if (tx.mocked) {
    return (
      <span className="ml-2 rounded bg-spend/15 px-1 text-[9px] uppercase text-spend">
        mocked
      </span>
    );
  }
  return null;
}

/**
 * Authority history — the ordered record left after the institution dissolves.
 * Collapsible; docked bottom-left of the graph so it stays visible while the
 * graph itself empties on dissolution.
 */
export function Timeline({ events }: { events: AuthorityEvent[] }) {
  const [open, setOpen] = useState(true);

  // agentId → role, built from the log so rows read well after dissolution.
  const roleByAgent = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of events) {
      if (e.type === "agent.spawned" || e.type === "agent.updated") {
        m.set(e.payload.id, e.payload.role);
      }
    }
    return m;
  }, [events]);
  const roleOf = (id: string) => roleByAgent.get(id) ?? `${id.slice(0, 8)}…`;

  if (events.length === 0) return null;

  return (
    <div className="absolute bottom-4 left-4 z-10 w-80 overflow-hidden rounded-xl border border-edge bg-panel/95 shadow-2xl shadow-black/50 backdrop-blur">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-2.5 text-left transition hover:bg-white/5"
      >
        <span className="flex items-center gap-2">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-300">
            Authority history
          </span>
          <span className="rounded-full bg-edge px-1.5 text-[10px] text-slate-400">
            {events.length}
          </span>
        </span>
        <span className="text-slate-500">{open ? "▾" : "▸"}</span>
      </button>

      {open && (
        <ol className="max-h-72 overflow-y-auto px-3 pb-3">
          {events.map((event) => {
            const { tone, title, detail } = describe(event, roleOf);
            return (
              <li
                key={`${event.missionId}:${event.seq}`}
                className="flex items-start gap-2.5 border-t border-edge/60 py-1.5 first:border-t-0"
              >
                <span className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${DOT[tone]}`} />
                <span className="w-10 shrink-0 pt-px font-mono text-[10px] text-slate-600">
                  {clockTime(event.at)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className={`text-[11px] ${TEXT[tone]}`}>{title}</span>
                  <TxBadge event={event} />
                  {detail && (
                    <span className="block truncate text-[10px] text-slate-500">{detail}</span>
                  )}
                </span>
                <span className="shrink-0 pt-px font-mono text-[9px] text-slate-700">
                  #{event.seq}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
