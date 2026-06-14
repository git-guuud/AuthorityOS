"use client";

import { useMemo, useState } from "react";
import type { AuthorityEvent } from "@authorityos/shared";
import { COLORS, FONT_MONO } from "@/lib/theme";
import { useToast } from "@/lib/toast";

/** Format a smallest-unit token amount (USDC 6dp) as a human USDC string. */
const usdc = (amount: string): string =>
  `${(Number(amount) / 1e6).toFixed(2)} USDC`;
/** ISO datetime → HH:MM:SS. */
const clockTime = (iso: string): string =>
  iso.length >= 19 ? iso.slice(11, 19) : iso;
const short = (hash: string): string => `${hash.slice(0, 6)}…${hash.slice(-4)}`;

type Tone = "authority" | "spend" | "revoke" | "active" | "muted";

const DOT: Record<Tone, string> = {
  authority: COLORS.auth,
  spend: COLORS.spend,
  revoke: COLORS.blocked,
  active: COLORS.active,
  muted: COLORS.faint,
};

interface Row {
  tone: Tone;
  title: string;
  detail?: string;
}

/** Map an event to a history row; `roleOf` resolves agentIds to human roles. */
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
    case "collaboration.requested":
      return {
        tone: "active",
        title: `${roleOf(event.payload.fromAgentId)} asked ${roleOf(event.payload.toAgentId)} for help`,
        detail: event.payload.ask,
      };
    case "collaboration.resolved":
      return event.payload.status === "fulfilled"
        ? {
            tone: "active",
            title: `${roleOf(event.payload.toAgentId)} helped ${roleOf(event.payload.fromAgentId)}`,
            detail: "peer paid via x402 — a runtime interdependency",
          }
        : {
            tone: "revoke",
            title: `Peer request declined`,
            detail: event.payload.declineReason ?? "not fulfilled",
          };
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

/** A BaseScan link (or mocked badge) for a transaction.updated event. */
function TxBadge({ event }: { event: AuthorityEvent }) {
  const { toast } = useToast();
  if (event.type !== "transaction.updated") return null;
  const tx = event.payload;
  const isLink = tx.explorerUrl && tx.hash;
  if (!isLink && !tx.mocked) return null;
  return (
    <button
      onClick={() => {
        if (isLink) {
          window.open(tx.explorerUrl!, "_blank", "noopener");
          toast("Opening BaseScan ↗", short(tx.hash!));
        } else {
          toast("Signed in MetaMask", "no on-chain tx");
        }
      }}
      style={{
        marginTop: 4,
        display: "inline-flex",
        alignItems: "center",
        gap: 5,
        padding: "2px 8px",
        borderRadius: 6,
        cursor: "pointer",
        background: isLink ? "rgba(52,210,232,.06)" : "rgba(255,255,255,.05)",
        border: `1px solid ${isLink ? "rgba(52,210,232,.25)" : "rgba(255,255,255,.14)"}`,
        color: isLink ? COLORS.spendSoft : COLORS.dim,
        fontFamily: FONT_MONO,
        fontSize: 10,
      }}
    >
      {isLink ? `BaseScan · ${short(tx.hash!)} ↗` : "signed in MetaMask"}
    </button>
  );
}

/**
 * Authority history — the ordered record of every authority action, newest
 * first. Collapsible; sits beneath the authority graph and stays populated
 * after the institution dissolves.
 */
export function Timeline({ events }: { events: AuthorityEvent[] }) {
  const [open, setOpen] = useState(true);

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

  // Newest first, matching the design.
  const ordered = useMemo(() => [...events].reverse(), [events]);

  return (
    <div
      style={{
        flex: "0 0 auto",
        borderRadius: 14,
        background:
          "linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.018))",
        border: "1px solid rgba(255,255,255,.08)",
        backdropFilter: "blur(14px)",
        overflow: "hidden",
      }}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "12px 16px",
          cursor: "pointer",
          background: "transparent",
          border: "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: "#c3cadb" }}>
            Authority history
          </span>
          <span
            style={{
              fontSize: 10,
              padding: "1px 7px",
              borderRadius: 999,
              background: "rgba(255,255,255,.06)",
              color: "#828ba3",
              fontFamily: FONT_MONO,
            }}
          >
            {events.length}
          </span>
        </div>
        <span
          style={{
            color: COLORS.faint,
            fontSize: 13,
            transform: open ? "rotate(0deg)" : "rotate(-90deg)",
            transition: "transform .25s",
          }}
        >
          ⌄
        </span>
      </button>

      {open && events.length > 0 && (
        <div
          className="scroll"
          style={{ maxHeight: 206, overflowY: "auto", padding: "2px 16px 14px" }}
        >
          {ordered.map((event) => {
            const { tone, title, detail } = describe(event, roleOf);
            return (
              <div
                key={`${event.missionId}:${event.seq}`}
                style={{ display: "flex", gap: 11, padding: "7px 0" }}
              >
                <div
                  style={{
                    flex: "0 0 auto",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    paddingTop: 3,
                  }}
                >
                  <span
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      background: DOT[tone],
                      boxShadow: `0 0 7px ${DOT[tone]}`,
                    }}
                  />
                  <span
                    style={{
                      flex: 1,
                      width: 1,
                      background: "rgba(255,255,255,.08)",
                      marginTop: 3,
                    }}
                  />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "baseline",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span
                      style={{ fontSize: 12.5, color: "#c3cadb", lineHeight: 1.4 }}
                    >
                      {title}
                    </span>
                    <span
                      style={{
                        flex: "0 0 auto",
                        fontSize: 10,
                        color: COLORS.faint,
                        fontFamily: FONT_MONO,
                      }}
                    >
                      {clockTime(event.at)}
                    </span>
                  </div>
                  {detail && (
                    <div
                      style={{
                        fontSize: 11,
                        color: COLORS.faint,
                        marginTop: 2,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {detail}
                    </div>
                  )}
                  <TxBadge event={event} />
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
