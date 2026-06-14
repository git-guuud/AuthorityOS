"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import type { Mission } from "@authorityos/shared";
import { AuthorityGraph } from "@/components/AuthorityGraph";
import { ConnectWallet } from "@/components/ConnectWallet";
import { MissionPanel } from "@/components/MissionPanel";
import { ReportPanel } from "@/components/ReportPanel";
import { Timeline } from "@/components/Timeline";
import { useAuthorityGraph } from "@/lib/useAuthorityGraph";
import { useMissionTimeline } from "@/lib/useMissionTimeline";
import { COLORS, FONT_MONO } from "@/lib/theme";

// Survives a page reload so the graph can re-scope to the in-flight mission and
// rebuild it from the orchestrator snapshot instead of starting blank.
const CURRENT_MISSION_KEY = "authorityos.currentMissionId";
const LEFT_W_KEY = "authorityos.leftWidth";
const RIGHT_W_KEY = "authorityos.rightWidth";

const clamp = (v: number, min: number, max: number) =>
  Math.max(min, Math.min(max, v));

/**
 * A draggable column divider. Reports the incremental pointer delta as the user
 * drags, so the parent can grow/shrink the adjacent panel.
 */
function ResizeHandle({ onDrag }: { onDrag: (dx: number) => void }) {
  const last = useRef(0);
  function onPointerDown(e: React.PointerEvent) {
    e.preventDefault();
    last.current = e.clientX;
    const move = (ev: PointerEvent) => {
      onDrag(ev.clientX - last.current);
      last.current = ev.clientX;
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }
  return (
    <div
      onPointerDown={onPointerDown}
      title="Drag to resize"
      style={{
        flex: "0 0 auto",
        width: 9,
        cursor: "col-resize",
        alignSelf: "stretch",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <div
        style={{
          width: 3,
          height: 40,
          borderRadius: 3,
          background: "rgba(255,255,255,.12)",
        }}
      />
    </div>
  );
}

export default function Home() {
  const { isConnected } = useAccount();

  // The mission the graph is scoped to. Restored from the last session on mount.
  const [missionId, setMissionId] = useState<string | undefined>(undefined);

  // Resizable column widths (px), persisted across reloads.
  const [leftW, setLeftW] = useState(320);
  const [rightW, setRightW] = useState(460);

  useEffect(() => {
    const saved = localStorage.getItem(CURRENT_MISSION_KEY);
    if (saved) setMissionId(saved);
    const l = Number(localStorage.getItem(LEFT_W_KEY));
    if (l) setLeftW(clamp(l, 260, 560));
    const r = Number(localStorage.getItem(RIGHT_W_KEY));
    if (r) setRightW(clamp(r, 340, 860));
  }, []);
  useEffect(() => {
    localStorage.setItem(LEFT_W_KEY, String(leftW));
  }, [leftW]);
  useEffect(() => {
    localStorage.setItem(RIGHT_W_KEY, String(rightW));
  }, [rightW]);

  function onMissionCreated(created: Mission) {
    localStorage.setItem(CURRENT_MISSION_KEY, created.id);
    setMissionId(created.id);
  }
  function onReset() {
    localStorage.removeItem(CURRENT_MISSION_KEY);
    setMissionId(undefined);
  }

  const {
    mission,
    agents,
    delegations,
    collaborations,
    capabilities,
    transactions,
    lastSpend,
    lastFailure,
    lastTrade,
    report,
    reportStatus,
  } = useAuthorityGraph(missionId);

  const timeline = useMissionTimeline(missionId);

  // A node hover shared across the graph and the ledger — hovering one
  // highlights the matching rows/cards in the other.
  const [hover, setHover] = useState<string | null>(null);

  // Live mission aggregates. Spend only ever lands on the buying agent's budget
  // (x402 purchases), so summing every agent's `spent` is the true mission total.
  const stats = useMemo(() => {
    let spent = 0n;
    for (const a of agents.values()) spent += BigInt(a.budget.spent);
    let inflight = 0n;
    for (const c of capabilities.values()) {
      if (c.status === "purchasing") inflight += BigInt(c.price);
    }
    const acquired = [...capabilities.values()].filter(
      (c) => c.status === "acquired",
    ).length;
    return {
      spent: spent.toString(),
      inflight: inflight.toString(),
      agentCount: agents.size,
      capabilityCount: acquired,
    };
  }, [agents, capabilities]);

  const isActive = mission != null;

  return (
    <div
      style={{
        height: "100vh",
        width: "100vw",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
        gap: 13,
        padding: 13,
      }}
    >
      <>
        {/* ===== TOP BAR ===== */}
        <header
          style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 16,
            padding: "11px 16px",
            borderRadius: 14,
            background:
              "linear-gradient(180deg, rgba(255,255,255,.05), rgba(255,255,255,.02))",
            border: "1px solid rgba(255,255,255,.08)",
            boxShadow: "inset 0 1px 0 rgba(255,255,255,.05)",
            backdropFilter: "blur(14px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
            <div
              style={{
                width: 34,
                height: 34,
                borderRadius: 10,
                display: "grid",
                placeItems: "center",
                background:
                  "radial-gradient(120% 120% at 30% 0%, rgba(155,140,255,.4), rgba(52,210,232,.18)),#0b1020",
                border: "1px solid rgba(155,140,255,.4)",
                boxShadow: "0 0 22px rgba(155,140,255,.25)",
              }}
            >
              <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                <line x1="10" y1="4" x2="5" y2="14" stroke="#9b8cff" strokeWidth="1.4" />
                <line x1="10" y1="4" x2="15" y2="14" stroke="#34d2e8" strokeWidth="1.4" />
                <circle cx="10" cy="4" r="2.4" fill="#b9aeff" />
                <circle cx="5" cy="14.5" r="2.1" fill="#34d2e8" />
                <circle cx="15" cy="14.5" r="2.1" fill="#34e6a0" />
              </svg>
            </div>
            <div style={{ lineHeight: 1.1 }}>
              <div style={{ fontSize: 15.5, fontWeight: 700, letterSpacing: ".2px" }}>
                Authority<span style={{ color: COLORS.auth }}>OS</span>
              </div>
              <div
                style={{
                  fontSize: 10,
                  color: COLORS.faint,
                  letterSpacing: ".6px",
                  textTransform: "uppercase",
                  fontFamily: FONT_MONO,
                }}
              >
                Temporary AI Institutions
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 12px",
                borderRadius: 999,
                background: "rgba(255,255,255,.04)",
                border: "1px solid rgba(255,255,255,.08)",
                fontFamily: FONT_MONO,
                fontSize: 11.5,
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: isConnected ? COLORS.active : COLORS.faint,
                  animation: isConnected ? "statusPulse 1.8s infinite" : "none",
                }}
              />
              <span
                style={{
                  color: isConnected ? COLORS.active : COLORS.faint,
                  fontWeight: 600,
                  letterSpacing: ".4px",
                }}
              >
                {isConnected ? "Live" : "Offline"}
              </span>
              <span style={{ color: "#3a4154" }}>·</span>
              <span style={{ color: "#8a92a8" }}>Base</span>
            </div>
            <ConnectWallet />
          </div>
        </header>

        {/* ===== MAIN ROW ===== */}
        <div
          style={{
            flex: "1 1 auto",
            minHeight: 0,
            display: "flex",
            gap: 13,
          }}
        >
          <MissionPanel
            mission={mission}
            stats={stats}
            reportStatus={reportStatus}
            width={leftW}
            onMissionCreated={onMissionCreated}
          />

          <ResizeHandle
            onDrag={(dx) => setLeftW((w) => clamp(w + dx, 260, 560))}
          />

          <ReportPanel
            mission={mission}
            report={report}
            reportStatus={reportStatus}
            agents={agents}
            delegations={delegations}
            capabilities={capabilities}
            transactions={transactions}
            hover={hover}
            setHover={setHover}
          />

          {isActive && (
            <ResizeHandle
              onDrag={(dx) => setRightW((w) => clamp(w - dx, 340, 860))}
            />
          )}

          {isActive && (
            <aside
              style={{
                flex: `0 0 ${rightW}px`,
                display: "flex",
                flexDirection: "column",
                gap: 13,
                minHeight: 0,
              }}
            >
              <AuthorityGraph
                agents={agents}
                delegations={delegations}
                collaborations={collaborations}
                lastSpend={lastSpend}
                lastFailure={lastFailure}
                lastTrade={lastTrade}
                hover={hover}
                setHover={setHover}
                onReset={onReset}
              />
              <Timeline events={timeline} />
            </aside>
          )}
        </div>
      </>
    </div>
  );
}
