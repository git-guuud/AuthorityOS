"use client";

import { useEffect, useMemo, useState } from "react";
import type { Mission } from "@authorityos/shared";
import { AuthorityGraph } from "@/components/AuthorityGraph";
import { ConnectWallet } from "@/components/ConnectWallet";
import { MissionPanel } from "@/components/MissionPanel";
import { ReportPanel } from "@/components/ReportPanel";
import { Timeline } from "@/components/Timeline";
import { useAuthorityGraph } from "@/lib/useAuthorityGraph";
import { useMissionTimeline } from "@/lib/useMissionTimeline";

// Survives a page reload so the graph can re-scope to the in-flight mission and
// rebuild it from the orchestrator snapshot instead of starting blank.
const CURRENT_MISSION_KEY = "authorityos.currentMissionId";

export default function Home() {
  // The mission the graph is scoped to. Restored from the last session on mount
  // (client-only — avoids touching localStorage during SSR).
  const [missionId, setMissionId] = useState<string | undefined>(undefined);

  useEffect(() => {
    const saved = localStorage.getItem(CURRENT_MISSION_KEY);
    if (saved) setMissionId(saved);
  }, []);

  function onMissionCreated(created: Mission) {
    localStorage.setItem(CURRENT_MISSION_KEY, created.id);
    setMissionId(created.id);
  }

  const {
    mission,
    agents,
    delegations,
    capabilities,
    transactions,
    lastSpend,
    lastFailure,
    lastTrade,
    report,
    reportStatus,
    connected,
  } = useAuthorityGraph(missionId);

  // The artifact panel slides in when report synthesis starts and stays for
  // the report + ledger; the user can dismiss and re-open it.
  const [artifactHidden, setArtifactHidden] = useState(false);
  useEffect(() => setArtifactHidden(false), [missionId]);
  const artifactAvailable = reportStatus !== "idle";
  const showArtifact = artifactAvailable && !artifactHidden;

  // The append-only authority history — stays populated after the graph
  // dissolves, and rebuilds from the server log on reload.
  const timeline = useMissionTimeline(missionId);

  // Live mission aggregates. Spend only ever lands on the buying agent's
  // budget (x402 purchases), so summing every agent's `spent` is the true
  // mission total with no double-counting against allocations.
  const stats = useMemo(() => {
    let spent = 0n;
    for (const a of agents.values()) spent += BigInt(a.budget.spent);
    const acquired = [...capabilities.values()].filter(
      (c) => c.status === "acquired",
    ).length;
    return {
      spent: spent.toString(),
      agentCount: agents.size,
      capabilityCount: acquired,
    };
  }, [agents, capabilities]);

  return (
    <main className="flex h-screen flex-col">
      <header className="flex items-center justify-between border-b border-edge bg-panel px-6 py-3">
        <div className="flex items-center gap-3">
          <div className="h-6 w-6 rounded-md bg-authority shadow-lg shadow-authority/40" />
          <div>
            <h1 className="text-sm font-semibold tracking-tight">AuthorityOS</h1>
            <p className="text-[10px] text-slate-500">
              Temporary AI institutions · programmable authority
            </p>
          </div>
        </div>
        <div className="flex items-center gap-4">
          <span
            className={`flex items-center gap-1.5 text-[10px] ${
              connected ? "text-active" : "text-slate-500"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connected ? "bg-active" : "bg-slate-600"
              }`}
            />
            {connected ? "Live" : "Offline"}
          </span>
          <ConnectWallet />
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <MissionPanel
          mission={mission}
          stats={stats}
          onMissionCreated={onMissionCreated}
        />
        <section className="relative min-w-0 flex-1">
          <AuthorityGraph
            missionId={missionId}
            agents={agents}
            delegations={delegations}
            capabilities={capabilities}
            transactions={transactions}
            lastSpend={lastSpend}
            lastFailure={lastFailure}
            lastTrade={lastTrade}
          />
          <Timeline events={timeline} />
          {artifactAvailable && artifactHidden && (
            <button
              onClick={() => setArtifactHidden(false)}
              className="absolute right-4 top-4 z-10 rounded-lg border border-edge bg-panel/95 px-3 py-1.5 text-xs text-slate-300 shadow-xl backdrop-blur transition hover:border-authority hover:text-authority"
            >
              📄 Mission artifact
            </button>
          )}
        </section>
        {showArtifact && (
          <ReportPanel
            report={report}
            reportStatus={reportStatus}
            agents={agents}
            delegations={delegations}
            capabilities={capabilities}
            transactions={transactions}
            onClose={() => setArtifactHidden(true)}
          />
        )}
      </div>
    </main>
  );
}
