"use client";

import { useEffect, useMemo, useState } from "react";
import type { Agent, Collaboration, Delegation } from "@authorityos/shared";
import { COLORS, FONT_MONO } from "@/lib/theme";
import type { FailurePulse, SpendPulse, TradePulse } from "@/lib/useAuthorityGraph";

// ── Layout geometry (abstract units; the SVG scales to fit its container) ──
const W_CARD = 168;
const H_CARD = 84;
const H_ROOT = 84;
const GAP_X = 36;
const ROW_H = 172;
const PAD_X = 18;
const PAD_Y = 20;

/** Accent per agent kind — purple authority at the top, cyan spend below. */
const KIND_ACCENT: Record<Agent["kind"], string> = {
  root: COLORS.authSoft,
  manager: COLORS.auth,
  specialist: COLORS.spend,
};
const KIND_VALCOLOR: Record<Agent["kind"], string> = {
  root: COLORS.dim,
  manager: COLORS.authSoft,
  specialist: COLORS.spendSoft,
};
const KIND_LABEL: Record<Agent["kind"], string> = {
  root: "Human · EOA",
  manager: "Orchestrator agent",
  specialist: "Worker agent",
};

const fmt0 = (units: string): string => (Number(units) / 1e6).toFixed(0);
const fmt2 = (units: string): string => (Number(units) / 1e6).toFixed(2);

function depthOf(agent: Agent, byId: Map<string, Agent>): number {
  let depth = 0;
  let cur: Agent | undefined = agent;
  while (cur?.parentId) {
    depth++;
    cur = byId.get(cur.parentId);
    if (depth > 16) break; // cycle guard
  }
  return depth;
}

interface Placed {
  agent: Agent;
  x: number;
  y: number;
  h: number;
}

/** Deterministic layered layout: rows by depth, centered horizontally. */
function layout(agents: Agent[]): { placed: Placed[]; vw: number; vh: number } {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const byDepth = new Map<number, Agent[]>();
  for (const a of agents) {
    const d = depthOf(a, byId);
    (byDepth.get(d) ?? byDepth.set(d, []).get(d)!).push(a);
  }
  for (const row of byDepth.values()) {
    row.sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.id.localeCompare(b.id)
        : a.createdAt.localeCompare(b.createdAt),
    );
  }
  const depths = [...byDepth.keys()].sort((a, b) => a - b);
  const maxRow = Math.max(1, ...[...byDepth.values()].map((r) => r.length));
  const vw = maxRow * W_CARD + (maxRow - 1) * GAP_X + PAD_X * 2;
  const vh =
    PAD_Y * 2 + (depths.length - 1) * ROW_H + H_CARD;

  const placed: Placed[] = [];
  for (const d of depths) {
    const row = byDepth.get(d)!;
    const rowW = row.length * W_CARD + (row.length - 1) * GAP_X;
    const startX = (vw - rowW) / 2;
    row.forEach((agent, j) => {
      placed.push({
        agent,
        x: startX + j * (W_CARD + GAP_X),
        y: PAD_Y + d * ROW_H,
        h: agent.kind === "root" ? H_ROOT : H_CARD,
      });
    });
  }
  return { placed, vw, vh };
}

/** Cubic edge path from a parent's bottom-center to a child's top-center. */
function cubic(x1: number, y1: number, x2: number, y2: number): string {
  const dy = y2 - y1;
  return `M${x1} ${y1} C ${x1} ${y1 + dy * 0.55} ${x2} ${y2 - dy * 0.55} ${x2} ${y2}`;
}

/**
 * The point where the line from a card's center toward `(tx, ty)` exits the
 * card's bounding box — so a lateral edge emanates from the card's border rather
 * than its hidden center.
 */
function borderPoint(
  card: { x: number; y: number; h: number },
  tx: number,
  ty: number,
): { x: number; y: number } {
  const cx = card.x + W_CARD / 2;
  const cy = card.y + card.h / 2;
  const dx = tx - cx;
  const dy = ty - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const hw = W_CARD / 2;
  const hh = card.h / 2;
  const sx = dx === 0 ? Infinity : hw / Math.abs(dx);
  const sy = dy === 0 ? Infinity : hh / Math.abs(dy);
  const t = Math.min(sx, sy);
  return { x: cx + dx * t, y: cy + dy * t };
}

/**
 * A bowed quadratic path between two cards' borders — the bespoke shape for a
 * LATERAL collaboration edge, kept clear of the straight vertical delegation
 * edges. Returns the path plus the curve's apex (for a status label).
 */
function lateralPath(
  from: { x: number; y: number; h: number },
  to: { x: number; y: number; h: number },
): { d: string; apex: { x: number; y: number } } {
  const fc = { x: from.x + W_CARD / 2, y: from.y + from.h / 2 };
  const tc = { x: to.x + W_CARD / 2, y: to.y + to.h / 2 };
  const a1 = borderPoint(from, tc.x, tc.y);
  const a2 = borderPoint(to, fc.x, fc.y);
  const mx = (a1.x + a2.x) / 2;
  const my = (a1.y + a2.y) / 2;
  const dx = a2.x - a1.x;
  const dy = a2.y - a1.y;
  const len = Math.hypot(dx, dy) || 1;
  // Perpendicular bow, consistent side, scaled with distance (capped).
  const bow = Math.min(70, len * 0.22 + 20);
  const nx = (-dy / len) * bow;
  const ny = (dx / len) * bow;
  const cxp = mx + nx;
  const cyp = my + ny;
  return {
    d: `M${a1.x} ${a1.y} Q ${cxp} ${cyp} ${a2.x} ${a2.y}`,
    apex: { x: (mx + cxp) / 2, y: (my + cyp) / 2 },
  };
}

/**
 * Authority graph — the live org chart rendered as the AuthorityOS design's
 * bespoke SVG. Nodes are the root Smart Account + temporary agents; edges are
 * real ERC-7710 delegations. Spends pulse a cyan flow-dot along the feeding
 * edge, refusals flash the edge red ("blocked by caveat"), inter-agent settles
 * flow green, and revoked authority fades to a struck-through red card.
 */
export function AuthorityGraph({
  agents,
  delegations,
  collaborations,
  lastSpend,
  lastFailure,
  lastTrade,
  hover,
  setHover,
  onReset,
}: {
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  collaborations: Map<string, Collaboration>;
  lastSpend: SpendPulse | null;
  lastFailure: FailurePulse | null;
  lastTrade: TradePulse | null;
  hover: string | null;
  setHover: (id: string | null) => void;
  onReset: () => void;
}) {
  const [pulsingEdgeId, setPulsingEdgeId] = useState<string | null>(null);
  const [failingEdge, setFailingEdge] = useState<{
    edgeId: string;
    pulse: FailurePulse;
  } | null>(null);
  const [tradingEdge, setTradingEdge] = useState<string | null>(null);

  // A spend lands → pulse the active delegation edge feeding that agent.
  useEffect(() => {
    if (!lastSpend) return;
    const edge = [...delegations.values()].find(
      (d) => d.toAgentId === lastSpend.agentId && d.status !== "revoked",
    );
    if (!edge) return;
    setPulsingEdgeId(edge.id);
    const t = setTimeout(() => setPulsingEdgeId(null), 1400);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSpend?.seq]);

  // A purchase is refused → flash the inbound edge red (the rogue beat).
  useEffect(() => {
    if (!lastFailure) return;
    const edge = [...delegations.values()].find(
      (d) => d.toAgentId === lastFailure.agentId,
    );
    if (!edge) return;
    setFailingEdge({ edgeId: edge.id, pulse: lastFailure });
    const t = setTimeout(() => setFailingEdge(null), 2600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastFailure?.seq]);

  // An agent pays a PEER agent → pulse the connecting org edge green.
  useEffect(() => {
    if (!lastTrade) return;
    const edge =
      [...delegations.values()].find(
        (d) =>
          (d.fromAgentId === lastTrade.buyerAgentId &&
            d.toAgentId === lastTrade.sellerAgentId) ||
          (d.fromAgentId === lastTrade.sellerAgentId &&
            d.toAgentId === lastTrade.buyerAgentId),
      ) ??
      [...delegations.values()].find(
        (d) => d.toAgentId === lastTrade.sellerAgentId,
      );
    if (!edge) return;
    setTradingEdge(edge.id);
    const t = setTimeout(() => setTradingEdge(null), 2200);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastTrade?.seq]);

  const { placed, vw, vh, posById } = useMemo(() => {
    const { placed, vw, vh } = layout([...agents.values()]);
    const posById = new Map(placed.map((p) => [p.agent.id, p]));
    return { placed, vw, vh, posById };
  }, [agents]);

  const legend = [
    { c: COLORS.auth, t: "Authority / delegation" },
    { c: COLORS.spend, t: "Spend / payment" },
    { c: COLORS.active, t: "Peer request (runtime)" },
    { c: COLORS.blocked, t: "Blocked / revoked" },
  ];

  const edgeActive = (from: string, to: string) =>
    !hover || from === hover || to === hover;

  return (
    <div
      style={{
        flex: "1 1 auto",
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        borderRadius: 14,
        background:
          "linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.018))",
        border: "1px solid rgba(255,255,255,.08)",
        backdropFilter: "blur(14px)",
        overflow: "hidden",
      }}
    >
      {/* header */}
      <div
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "13px 16px",
          borderBottom: "1px solid rgba(255,255,255,.07)",
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 600, color: "#c3cadb" }}>
          Authority graph
        </div>
        <button
          onClick={onReset}
          style={{
            padding: "5px 11px",
            borderRadius: 8,
            cursor: "pointer",
            background: "rgba(255,255,255,.05)",
            border: "1px solid rgba(255,255,255,.12)",
            color: "#9aa3b8",
            fontSize: 11.5,
            fontWeight: 600,
          }}
        >
          ↺ New mission
        </button>
      </div>

      {/* legend */}
      <div
        style={{
          flex: "0 0 auto",
          display: "flex",
          flexWrap: "wrap",
          gap: "6px 14px",
          padding: "10px 16px",
          borderBottom: "1px solid rgba(255,255,255,.05)",
        }}
      >
        {legend.map((l) => (
          <div
            key={l.t}
            style={{ display: "flex", alignItems: "center", gap: 6 }}
          >
            <span
              style={{
                width: 9,
                height: 9,
                borderRadius: 3,
                background: l.c,
                boxShadow: `0 0 7px ${l.c}`,
              }}
            />
            <span style={{ fontSize: 11, color: "#9aa3b8" }}>{l.t}</span>
          </div>
        ))}
      </div>

      {/* stage */}
      <div
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          position: "relative",
          overflow: "hidden",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {placed.length === 0 ? (
          <div
            style={{
              fontSize: 12.5,
              color: COLORS.faint,
              fontFamily: FONT_MONO,
              textAlign: "center",
              padding: 24,
            }}
          >
            Spawning the institution…
          </div>
        ) : (
          // Edges, labels AND cards all live in one SVG coordinate space, so the
          // viewBox fit-transform keeps them perfectly aligned at any container
          // size (cards/labels are <foreignObject> HTML).
          <svg
            width="100%"
            height="100%"
            viewBox={`0 0 ${vw} ${vh}`}
            preserveAspectRatio="xMidYMid meet"
            style={{ position: "absolute", inset: 0 }}
          >
            <defs>
              <filter id="agraph-glow" x="-60%" y="-60%" width="220%" height="220%">
                <feGaussianBlur stdDeviation="2.4" result="b" />
                <feMerge>
                  <feMergeNode in="b" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              {/* Arrowheads for the lateral collaboration edges (peer requests). */}
              <marker
                id="agraph-collab-arrow"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M0 0 L10 5 L0 10 z" fill={COLORS.active} />
              </marker>
              <marker
                id="agraph-collab-arrow-declined"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M0 0 L10 5 L0 10 z" fill={COLORS.blocked} />
              </marker>
            </defs>

            {/* edges */}
            {[...delegations.values()].map((d) => {
              const from = posById.get(d.fromAgentId);
              const to = posById.get(d.toAgentId);
              if (!from || !to) return null;
              const x1 = from.x + W_CARD / 2;
              const y1 = from.y + from.h;
              const x2 = to.x + W_CARD / 2;
              const y2 = to.y;
              const path = cubic(x1, y1, x2, y2);
              const op = edgeActive(d.fromAgentId, d.toAgentId) ? 1 : 0.22;
              const failing = failingEdge?.edgeId === d.id;
              const revoked = d.status === "revoked";
              const pending = d.status === "pending";
              const pulsing = pulsingEdgeId === d.id;
              const trading = tradingEdge === d.id;
              let stroke: string = COLORS.auth;
              let glowCol = "rgba(155,140,255,.18)";
              if (failing) {
                stroke = COLORS.blocked;
                glowCol = "rgba(255,93,115,.18)";
              } else if (revoked) {
                stroke = "rgba(255,93,115,.4)";
              } else if (trading) {
                stroke = COLORS.active;
              } else if (pulsing) {
                stroke = COLORS.spend;
              }
              const flow = pulsing || trading;
              const flowColor = trading ? COLORS.active : COLORS.spend;
              return (
                <g key={d.id} style={{ opacity: op }}>
                  <path
                    d={path}
                    fill="none"
                    stroke={glowCol}
                    strokeWidth={7}
                    strokeLinecap="round"
                  />
                  <path
                    id={`agraph-${d.id}`}
                    d={path}
                    fill="none"
                    stroke={stroke}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeDasharray={
                      failing || revoked || pending ? "5 6" : undefined
                    }
                    style={
                      failing
                        ? { animation: "blockflash .9s ease-in-out infinite" }
                        : undefined
                    }
                  />
                  {flow && (
                    <>
                      <path
                        d={path}
                        fill="none"
                        stroke={flowColor}
                        strokeWidth={2.4}
                        strokeLinecap="round"
                        strokeDasharray="3 11"
                        style={{ animation: "dashflow .8s linear infinite" }}
                      />
                      <circle r={3.6} fill={flowColor} filter="url(#agraph-glow)">
                        <animateMotion
                          dur="1.5s"
                          repeatCount="indefinite"
                          keyPoints="0;1"
                          keyTimes="0;1"
                          calcMode="linear"
                        >
                          <mpath href={`#agraph-${d.id}`} />
                        </animateMotion>
                      </circle>
                    </>
                  )}
                </g>
              );
            })}

            {/* edge cap labels */}
            {[...delegations.values()].map((d) => {
              const from = posById.get(d.fromAgentId);
              const to = posById.get(d.toAgentId);
              if (!from || !to) return null;
              const failing = failingEdge?.edgeId === d.id;
              const lx = (from.x + to.x) / 2 + W_CARD / 2;
              const ly = (from.y + from.h + to.y) / 2;
              const col = failing ? COLORS.blocked : COLORS.authSoft;
              const bd = failing
                ? "rgba(255,93,115,.4)"
                : "rgba(155,140,255,.32)";
              return (
                <foreignObject
                  key={`l-${d.id}`}
                  x={lx - 55}
                  y={ly - 14}
                  width={110}
                  height={28}
                  style={{ overflow: "visible" }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      alignItems: "center",
                      width: "100%",
                      height: "100%",
                      opacity: edgeActive(d.fromAgentId, d.toAgentId) ? 1 : 0.3,
                    }}
                  >
                    <span
                      style={{
                        padding: "2px 7px",
                        borderRadius: 6,
                        background: "rgba(8,12,22,.86)",
                        border: `1px solid ${bd}`,
                        color: col,
                        fontFamily: FONT_MONO,
                        fontSize: 10,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {failing
                        ? failingEdge?.pulse.code === "authority-revoked"
                          ? "✕ revoked"
                          : "✕ blocked"
                        : `${fmt0(d.budgetCap)} USDC`}
                    </span>
                  </div>
                </foreignObject>
              );
            })}

            {/* lateral collaboration edges — runtime peer requests (a Writer
                asking a peer for a stat the plan didn't anticipate). Drawn
                between the delegation tree and the cards so the cards sit on top
                of the edge ends. */}
            {[...collaborations.values()].map((c) => {
              const from = posById.get(c.fromAgentId);
              const to = posById.get(c.toAgentId);
              if (!from || !to) return null;
              const { d, apex } = lateralPath(from, to);
              const declined = c.status === "declined";
              const fulfilled = c.status === "fulfilled";
              const col = declined ? COLORS.blocked : COLORS.active;
              const op = edgeActive(c.fromAgentId, c.toAgentId) ? 1 : 0.18;
              const marker = declined
                ? "url(#agraph-collab-arrow-declined)"
                : "url(#agraph-collab-arrow)";
              const label = declined ? "✕ declined" : fulfilled ? "✓ paid" : "↳ asked";
              return (
                <g key={c.id} style={{ opacity: op }}>
                  <title>{`Peer request — ${c.ask}`}</title>
                  <path
                    id={`agraph-collab-${c.id}`}
                    d={d}
                    fill="none"
                    stroke={col}
                    strokeWidth={1.8}
                    strokeLinecap="round"
                    strokeDasharray={fulfilled ? undefined : "5 5"}
                    markerEnd={marker}
                    opacity={fulfilled ? 0.95 : 0.7}
                  />
                  {fulfilled && (
                    <circle r={3} fill={col} filter="url(#agraph-glow)">
                      <animateMotion
                        dur="1.8s"
                        repeatCount="indefinite"
                        keyPoints="0;1"
                        keyTimes="0;1"
                        calcMode="linear"
                      >
                        <mpath href={`#agraph-collab-${c.id}`} />
                      </animateMotion>
                    </circle>
                  )}
                  <foreignObject
                    x={apex.x - 44}
                    y={apex.y - 11}
                    width={88}
                    height={22}
                    style={{ overflow: "visible" }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "center",
                        alignItems: "center",
                        width: "100%",
                        height: "100%",
                      }}
                    >
                      <span
                        style={{
                          padding: "1px 6px",
                          borderRadius: 6,
                          background: "rgba(8,12,22,.86)",
                          border: `1px solid ${declined ? "rgba(255,93,115,.45)" : "rgba(52,230,160,.4)"}`,
                          color: col,
                          fontFamily: FONT_MONO,
                          fontSize: 9.5,
                          fontWeight: 600,
                          whiteSpace: "nowrap",
                        }}
                      >
                        {label}
                      </span>
                    </div>
                  </foreignObject>
                </g>
              );
            })}

            {/* node cards */}
            {placed.map(({ agent, x, y, h }) => {
              const CPAD = 16; // breathing room inside the foreignObject for the card's shadow / hover scale
              const accent = KIND_ACCENT[agent.kind];
              const revoked = agent.status === "revoked";
              const live =
                !hover &&
                (agent.status === "working" ||
                  (lastSpend?.agentId === agent.id && pulsingEdgeId != null));
              const hov = hover === agent.id;
              const dim = !!hover && !hov;
              const cardAccent = revoked ? COLORS.blocked : accent;
              const value = revoked
                ? "revoked"
                : agent.kind === "root"
                  ? agent.address
                    ? `${agent.address.slice(0, 6)}…${agent.address.slice(-4)}`
                    : "EOA"
                  : `${fmt2(agent.budget.remaining)} USDC`;
              const valColor = revoked
                ? COLORS.blocked
                : KIND_VALCOLOR[agent.kind];
              return (
                <foreignObject
                  key={agent.id}
                  x={x - CPAD}
                  y={y - CPAD}
                  width={W_CARD + CPAD * 2}
                  height={h + CPAD * 2}
                  style={{ overflow: "visible" }}
                >
                  <div
                    style={{
                      width: "100%",
                      height: "100%",
                      padding: CPAD,
                      boxSizing: "border-box",
                    }}
                  >
                    <div
                      onMouseEnter={() => setHover(agent.id)}
                      onMouseLeave={() => setHover(null)}
                      style={{
                        position: "relative",
                        width: "100%",
                        height: "100%",
                        borderRadius: 11,
                        padding: "9px 11px",
                        cursor: "default",
                        boxSizing: "border-box",
                        overflow: "hidden",
                        background: hov
                          ? "rgba(255,255,255,.09)"
                          : "linear-gradient(180deg, rgba(255,255,255,.06), rgba(255,255,255,.02))",
                        border: `1px solid ${
                          hov
                            ? cardAccent
                            : live
                              ? "rgba(52,210,232,.4)"
                              : "rgba(255,255,255,.1)"
                        }`,
                        boxShadow: hov
                          ? `0 0 0 1px ${cardAccent}, 0 8px 26px rgba(0,0,0,.4)`
                          : live
                            ? "0 0 18px rgba(52,210,232,.22)"
                            : "0 6px 18px rgba(0,0,0,.3)",
                        opacity: revoked ? 0.42 : dim ? 0.4 : 1,
                        filter: revoked ? "grayscale(.6)" : "none",
                        transform: hov ? "scale(1.03)" : "scale(1)",
                        transition:
                          "transform .18s, box-shadow .18s, opacity .25s, border-color .2s",
                      }}
                    >
                      <div
                        style={{
                          position: "absolute",
                          top: 0,
                          left: 14,
                          right: 14,
                          height: 2.5,
                          borderRadius: "0 0 3px 3px",
                          background: cardAccent,
                          boxShadow: `0 0 9px ${cardAccent}`,
                        }}
                      />
                      <div
                        style={{ display: "flex", alignItems: "center", gap: 6 }}
                      >
                        <span
                          style={{
                            fontSize: 14,
                            fontWeight: 700,
                            color: revoked ? COLORS.faint : COLORS.txt,
                            letterSpacing: "-.1px",
                            textDecoration: revoked ? "line-through" : "none",
                            whiteSpace: "nowrap",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                          }}
                        >
                          {agent.role}
                        </span>
                        {live && (
                          <span
                            style={{
                              flex: "0 0 auto",
                              width: 6,
                              height: 6,
                              borderRadius: "50%",
                              background: COLORS.spend,
                              boxShadow: `0 0 7px ${COLORS.spend}`,
                              animation: "statusPulse 1.4s infinite",
                            }}
                          />
                        )}
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: COLORS.faint,
                          fontFamily: FONT_MONO,
                          marginTop: 3,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {KIND_LABEL[agent.kind]}
                      </div>
                      <div
                        style={{
                          fontSize: agent.kind === "root" ? 12 : 14,
                          fontWeight: 600,
                          color: valColor,
                          fontFamily: FONT_MONO,
                          marginTop: 6,
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {value}
                      </div>
                    </div>
                  </div>
                </foreignObject>
              );
            })}
          </svg>
        )}
      </div>
    </div>
  );
}
