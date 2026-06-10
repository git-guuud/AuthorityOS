"use client";

import { useState } from "react";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import type { PublicClient } from "viem";
import type { Address, Mission } from "@authorityos/shared";
import {
  createMission,
  fetchOrchestratorConfig,
  postRootDelegation,
  usdcToSmallestUnit,
} from "@/lib/orchestrator";
import {
  buildUserRootSmartAccount,
  signRootDelegation,
} from "@/lib/rootDelegation";
import { DEMO_MISSION } from "@/lib/demoMission";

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
  const { data: walletClient } = useWalletClient();
  const publicClient = usePublicClient();
  const [goal, setGoal] = useState<string>(DEMO_MISSION.goal);
  const [budgetUsdc, setBudgetUsdc] = useState<string>(DEMO_MISSION.budgetUsdc);
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function launch(missionGoal: string, missionBudgetUsdc: string) {
    if (!address) return;
    setSubmitting(true);
    setError(null);
    try {
      const budget = usdcToSmallestUnit(missionBudgetUsdc);
      const config = await fetchOrchestratorConfig();

      // Option A: when the orchestrator runs a real DelegationPort, the ROOT →
      // Manager edge must be signed by the user's Smart Account in the browser.
      // Otherwise (mock) we keep the one-call path with the plain EOA as root.
      let rootAccountAddress: string = address;
      let rootSA: Awaited<
        ReturnType<typeof buildUserRootSmartAccount>
      > | null = null;
      if (config.rootDelegationRequired) {
        if (!walletClient || !publicClient) {
          throw new Error("Wallet not ready to sign the root delegation");
        }
        setPhase("Preparing your Smart Account…");
        rootSA = await buildUserRootSmartAccount({
          walletClient,
          // wagmi and the toolkit each resolve their own (identical) viem copy,
          // so TS sees two unrelated PublicClient types — same client at runtime.
          publicClient: publicClient as unknown as PublicClient,
        });
        rootAccountAddress = rootSA.address;
      }

      const { mission, rootDelegation } = await createMission({
        goal: missionGoal,
        budget,
        rootAccount: rootAccountAddress,
      });

      if (rootDelegation.required && rootSA) {
        setPhase("Awaiting your signature in MetaMask…");
        const wire = await signRootDelegation({
          rootAccount: rootSA,
          managerAddress: rootDelegation.managerAddress as Address,
          chainId: rootDelegation.chainId,
          tokenAddress: rootDelegation.tokenAddress as Address,
          budgetCap: rootDelegation.budgetCap,
        });
        setPhase("Granting authority to the Manager…");
        await postRootDelegation(mission.id, wire);
      }

      onMissionCreated(mission);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to create mission");
    } finally {
      setSubmitting(false);
      setPhase(null);
    }
  }

  const onSubmit = () => launch(goal, budgetUsdc);

  // One-click reproducible demo: reset the form to the canonical mission and
  // launch it, so every demo run starts from identical inputs and renders the
  // same known-good graph.
  function runSampleMission() {
    setGoal(DEMO_MISSION.goal);
    setBudgetUsdc(DEMO_MISSION.budgetUsdc);
    void launch(DEMO_MISSION.goal, DEMO_MISSION.budgetUsdc);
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
            ? (phase ?? "Launching…")
            : running
              ? "Mission in progress"
              : "Launch mission"}
      </button>

      <button
        onClick={runSampleMission}
        disabled={!isConnected || submitting || running}
        className="-mt-2 text-xs text-slate-400 underline-offset-2 transition hover:text-authority hover:underline disabled:opacity-40 disabled:hover:no-underline"
        title="Reset to the canonical mission and launch — reproducible demo"
      >
        ✨ Run sample mission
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
        When the orchestrator runs the real DelegationPort, launching prompts you
        to sign the root → Manager ERC-7710 delegation from your MetaMask Smart
        Account — a real, budget-capped grant. Deeper edges are signed by the
        agent Smart Accounts; x402 purchases and off-chain revocation follow.
      </p>
    </div>
  );
}
