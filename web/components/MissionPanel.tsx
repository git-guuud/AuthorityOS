"use client";

import { useState } from "react";
import { useAccount } from "wagmi";
import type { Mission } from "@authorityos/shared";
import { createMission } from "@/lib/orchestrator";

const STATUS_LABEL: Record<Mission["status"], string> = {
  draft: "Draft",
  planning: "Planning institution…",
  executing: "Executing",
  dissolving: "Dissolving",
  completed: "Completed",
  failed: "Failed",
};

export interface MissionStats {
  /** Total spent across the institution, smallest token unit (USDC 6dp). */
  spent: string;
  agentCount: number;
  capabilityCount: number;
}

export function MissionPanel({
  mission,
  stats,
  onMissionCreated,
}: {
  mission: Mission | null;
  stats: MissionStats;
  /** Fired with the freshly-created mission so the parent can scope the graph. */
  onMissionCreated: (mission: Mission) => void;
}) {
  const { address, isConnected } = useAccount();
  const [goal, setGoal] = useState(
    "Research the 2026 NFT gaming market and draft a launch brief.",
  );
  const [budgetUsdc, setBudgetUsdc] = useState("50");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onSubmit() {
    if (!address) return;
    setSubmitting(true);
    setError(null);
    try {
      // USDC has 6 decimals; budget stored in smallest unit.
      const budget = (BigInt(Math.round(Number(budgetUsdc) * 1e6))).toString();
      const created = await createMission({ goal, budget, rootAccount: address });
      onMissionCreated(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create mission");
    } finally {
      setSubmitting(false);
    }
  }

  const running =
    mission != null &&
    mission.status !== "completed" &&
    mission.status !== "failed";

  return (
    <div className="flex w-80 shrink-0 flex-col gap-4 border-r border-edge bg-panel p-5">
      <div>
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
          Mission
        </h2>
        <p className="mt-1 text-xs text-slate-500">
          Grant a budget; the institution forms itself.
        </p>
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-slate-400">Goal</span>
        <textarea
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          rows={4}
          disabled={running}
          className="resize-none rounded-lg border border-edge bg-canvas p-2 text-sm text-slate-200 outline-none focus:border-authority disabled:opacity-60"
        />
      </label>

      <label className="flex flex-col gap-1">
        <span className="text-xs text-slate-400">Budget (USDC)</span>
        <input
          value={budgetUsdc}
          onChange={(e) => setBudgetUsdc(e.target.value)}
          inputMode="decimal"
          disabled={running}
          className="rounded-lg border border-edge bg-canvas p-2 font-mono text-sm text-slate-200 outline-none focus:border-authority disabled:opacity-60"
        />
      </label>

      <button
        onClick={onSubmit}
        disabled={!isConnected || submitting || running}
        className="rounded-lg bg-authority px-4 py-2 text-sm font-medium text-white transition hover:brightness-110 disabled:opacity-50"
      >
        {!isConnected
          ? "Connect wallet first"
          : submitting
            ? "Launching…"
            : running
              ? "Mission in progress"
              : "Launch mission"}
      </button>

      {error && <p className="text-xs text-revoke">{error}</p>}

      {mission && (
        <div className="mt-2 rounded-lg border border-edge bg-canvas p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-slate-400">Status</span>
            <span className="font-medium text-authority">
              {STATUS_LABEL[mission.status]}
            </span>
          </div>
          <div className="mt-2 flex items-center justify-between">
            <span className="text-slate-400">Budget</span>
            <span className="font-mono text-slate-300">
              {(Number(mission.budget) / 1e6).toFixed(2)} USDC
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-between">
            <span className="text-slate-400">Spent</span>
            <span className="font-mono text-spend">
              {(Number(stats.spent) / 1e6).toFixed(2)} USDC
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2 border-t border-edge pt-2">
            <div className="flex flex-col">
              <span className="font-mono text-base text-slate-200">
                {stats.agentCount}
              </span>
              <span className="text-[10px] text-slate-500">agents</span>
            </div>
            <div className="flex flex-col">
              <span className="font-mono text-base text-slate-200">
                {stats.capabilityCount}
              </span>
              <span className="text-[10px] text-slate-500">capabilities</span>
            </div>
          </div>
        </div>
      )}

      <p className="mt-auto text-[10px] leading-relaxed text-slate-600">
        Day 1 scaffold: the lifecycle is currently MOCKED end-to-end. Real
        ERC-7710 delegations (via 1Shot), Venice planning, and x402 purchases
        land in later milestones — see TODO.md.
      </p>
    </div>
  );
}
