"use client";

import { useMemo } from "react";
import { AuthorityGraph } from "@/components/AuthorityGraph";
import { ConnectWallet } from "@/components/ConnectWallet";
import { MissionPanel } from "@/components/MissionPanel";
import { useAuthorityGraph } from "@/lib/useAuthorityGraph";

export default function Home() {
  const {
    mission,
    agents,
    delegations,
    capabilities,
    transactions,
    lastSpend,
    connected,
  } = useAuthorityGraph();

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
        <MissionPanel mission={mission} stats={stats} />
        <section className="relative min-w-0 flex-1">
          <AuthorityGraph
            agents={agents}
            delegations={delegations}
            capabilities={capabilities}
            transactions={transactions}
            lastSpend={lastSpend}
          />
        </section>
      </div>
    </main>
  );
}
