"use client";

import { useState } from "react";
import { useAccount, useWalletClient } from "wagmi";
import type { Account, Chain, Transport, WalletClient } from "viem";
import type { Address, Mission } from "@authorityos/shared";
import {
  createMission,
  fetchOrchestratorConfig,
  postRootDelegation,
  usdcToSmallestUnit,
} from "@/lib/orchestrator";
import { requestRootGrant } from "@/lib/rootDelegation";
import { DEMO_MISSION } from "@/lib/demoMission";
import { COLORS, FONT_MONO, PANEL_BG, PANEL_BORDER } from "@/lib/theme";
import { useToast } from "@/lib/toast";

export interface MissionStats {
  /** Total spent across the institution, smallest token unit (USDC 6dp). */
  spent: string;
  /** Purchases mid-flight (status "purchasing"), smallest token unit. */
  inflight: string;
  agentCount: number;
  capabilityCount: number;
}

type ReportStatus = "idle" | "synthesizing" | "completed" | "failed";

/** Derive the console status pill from the live mission + report lifecycle. */
function deriveStatus(
  mission: Mission | null,
  reportStatus: ReportStatus,
): { label: string; color: string; live: boolean } {
  if (!mission)
    return { label: "Awaiting mission", color: COLORS.faint, live: false };
  if (mission.status === "failed")
    return { label: "Mission failed", color: COLORS.blocked, live: false };
  if (mission.status === "completed")
    return { label: "Mission complete", color: COLORS.active, live: true };
  if (mission.status === "dissolving")
    return { label: "Dissolving…", color: COLORS.spendSoft, live: true };
  if (reportStatus === "synthesizing")
    return { label: "Writing report…", color: COLORS.active, live: true };
  if (mission.status === "planning")
    return { label: "Spawning agents…", color: COLORS.active, live: true };
  if (mission.status === "executing")
    return { label: "Acquiring data…", color: COLORS.active, live: true };
  return { label: "Mission active", color: COLORS.active, live: true };
}

const fmt = (smallestUnits: string | number): string =>
  (Number(smallestUnits) / 1e6).toFixed(2);

/** Shared glass-card surface for the console's stacked panels. */
const card: React.CSSProperties = {
  padding: 15,
  borderRadius: 14,
  background: PANEL_BG,
  border: PANEL_BORDER,
  backdropFilter: "blur(14px)",
};
const sectionLabel: React.CSSProperties = {
  fontSize: 11,
  letterSpacing: ".7px",
  textTransform: "uppercase",
  color: "#828ba3",
  fontFamily: FONT_MONO,
};
const fieldShell: React.CSSProperties = {
  width: "100%",
  borderRadius: 10,
  background: "rgba(7,10,20,.7)",
  border: "1px solid rgba(255,255,255,.1)",
  color: COLORS.txt,
  outline: "none",
};

/**
 * Mission Console — the left column. Goal + budget inputs, the launch / sample
 * actions, the live status card (budget, spend bar with in-flight stripe, agent
 * and capability counters), and the authority-model footnote.
 *
 * The launch flow is the real one: it creates the mission and, when the
 * orchestrator runs the real DelegationPort, requests an ERC-7715 root → Manager
 * permission the user approves in MetaMask.
 */
export function MissionPanel({
  mission,
  stats,
  reportStatus,
  width,
  onMissionCreated,
}: {
  mission: Mission | null;
  stats: MissionStats;
  reportStatus: ReportStatus;
  /** Column width in px (the parent makes the panels resizable). */
  width: number;
  /** Fired with the freshly-created mission so the parent can scope the graph. */
  onMissionCreated: (mission: Mission) => void;
}) {
  const { address, isConnected } = useAccount();
  const { data: walletClient } = useWalletClient();
  const { toast } = useToast();
  const [goal, setGoal] = useState<string>("");
  const [budgetUsdc, setBudgetUsdc] = useState<string>(DEMO_MISSION.budgetUsdc);
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);

  const running =
    mission != null &&
    mission.status !== "completed" &&
    mission.status !== "failed";
  const status = deriveStatus(mission, reportStatus);

  async function launch(missionGoal: string, missionBudgetUsdc: string) {
    if (!isConnected || !address) {
      toast("Connect your wallet first");
      return;
    }
    if (!missionGoal.trim()) {
      toast("Enter a goal to launch");
      return;
    }
    setSubmitting(true);
    try {
      const budget = usdcToSmallestUnit(missionBudgetUsdc);
      const config = await fetchOrchestratorConfig();

      // Option A: the ROOT → Manager grant is an ERC-7715 permission the user
      // approves in MetaMask (MetaMask auto-upgrades the EOA to a 7702 smart
      // account). Otherwise (mock) we keep the one-call EOA path.
      if (config.rootDelegationRequired && !walletClient) {
        throw new Error("Wallet not ready to grant the root permission");
      }

      const { mission: created, rootDelegation } = await createMission({
        goal: missionGoal,
        budget,
        rootAccount: address,
      });

      if (rootDelegation.required && walletClient) {
        setPhase("Awaiting approval in MetaMask…");
        const wire = await requestRootGrant({
          walletClient: walletClient as WalletClient<
            Transport,
            Chain | undefined,
            Account
          >,
          managerAddress: rootDelegation.managerAddress as Address,
          chainId: rootDelegation.chainId,
          tokenAddress: rootDelegation.tokenAddress as Address,
          budgetCap: rootDelegation.budgetCap,
        });
        setPhase("Granting authority to the Manager…");
        await postRootDelegation(created.id, wire);
        toast("Root authority granted", "ERC-7715");
      }

      onMissionCreated(created);
    } catch (e) {
      toast(
        "Launch failed",
        e instanceof Error ? e.message.slice(0, 40) : undefined,
      );
    } finally {
      setSubmitting(false);
      setPhase(null);
    }
  }

  function runSampleMission() {
    setGoal(DEMO_MISSION.goal);
    setBudgetUsdc(DEMO_MISSION.budgetUsdc);
    void launch(DEMO_MISSION.goal, DEMO_MISSION.budgetUsdc);
  }

  const budgetNum = mission
    ? Number(mission.budget) / 1e6
    : parseFloat(budgetUsdc) || 0;
  const settledNum = Number(stats.spent) / 1e6;
  const inflightNum = Number(stats.inflight) / 1e6;
  const spentBarWidth = budgetNum
    ? Math.min(100, (settledNum / budgetNum) * 100)
    : 0;
  const inflightBarWidth = budgetNum
    ? Math.min(100, (inflightNum / budgetNum) * 100)
    : 0;

  const launchLabel = !isConnected
    ? "Connect wallet to launch"
    : submitting
      ? (phase ?? "Launching…")
      : running
        ? "Mission in progress"
        : "↯ Launch mission";

  return (
    <aside
      className="scroll"
      style={{
        flex: `0 0 ${width}px`,
        display: "flex",
        flexDirection: "column",
        gap: 12,
        minHeight: 0,
        overflowY: "auto",
        paddingRight: 2,
      }}
    >
      {/* Mission console */}
      <div style={card}>
        <div style={{ ...sectionLabel, marginBottom: 11 }}>Mission Console</div>

        <label
          style={{
            display: "block",
            fontSize: 12,
            color: "#9aa3b8",
            marginBottom: 6,
            fontWeight: 500,
          }}
        >
          Goal
        </label>
        <textarea
          rows={3}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          disabled={running}
          placeholder="Describe what this institution should accomplish…"
          style={{
            ...fieldShell,
            resize: "none",
            padding: "10px 11px",
            fontSize: 13,
            lineHeight: 1.45,
            opacity: running ? 0.6 : 1,
          }}
        />

        <label
          style={{
            display: "block",
            fontSize: 12,
            color: "#9aa3b8",
            margin: "12px 0 6px",
            fontWeight: 500,
          }}
        >
          Budget (USDC)
        </label>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "9px 11px",
            borderRadius: 10,
            background: "rgba(7,10,20,.7)",
            border: "1px solid rgba(255,255,255,.1)",
            opacity: running ? 0.6 : 1,
          }}
        >
          <span
            style={{
              fontFamily: FONT_MONO,
              color: COLORS.spend,
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            $
          </span>
          <input
            value={budgetUsdc}
            onChange={(e) =>
              setBudgetUsdc(e.target.value.replace(/[^0-9.]/g, ""))
            }
            inputMode="decimal"
            disabled={running}
            style={{
              flex: 1,
              background: "transparent",
              border: "none",
              outline: "none",
              color: COLORS.txt,
              fontFamily: FONT_MONO,
              fontSize: 14,
              fontWeight: 600,
            }}
          />
          <span
            style={{ fontFamily: FONT_MONO, color: COLORS.faint, fontSize: 11 }}
          >
            USDC
          </span>
        </div>

        <button
          onClick={() => launch(goal, budgetUsdc)}
          disabled={submitting || running}
          style={{
            width: "100%",
            marginTop: 14,
            padding: 12,
            borderRadius: 11,
            cursor: submitting || running ? "not-allowed" : "pointer",
            background: "linear-gradient(180deg,#a99bff,#8b7cff)",
            border: "1px solid rgba(155,140,255,.5)",
            color: "#0a0c16",
            fontSize: 14,
            fontWeight: 700,
            boxShadow: "0 6px 22px rgba(139,124,255,.38)",
            opacity: submitting || running ? 0.65 : 1,
          }}
        >
          {launchLabel}
        </button>
        <button
          onClick={runSampleMission}
          disabled={submitting || running}
          title="Reset to the canonical mission and launch — reproducible demo"
          style={{
            width: "100%",
            marginTop: 8,
            padding: 10,
            borderRadius: 11,
            cursor: submitting || running ? "not-allowed" : "pointer",
            background: "rgba(255,255,255,.04)",
            border: "1px solid rgba(255,255,255,.12)",
            color: "#c3cadb",
            fontSize: 13,
            fontWeight: 600,
            opacity: submitting || running ? 0.5 : 1,
          }}
        >
          Run sample mission
        </button>
      </div>

      {/* Status card */}
      <div style={card}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginBottom: 12,
          }}
        >
          <div style={sectionLabel}>Status</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              padding: "3px 9px",
              borderRadius: 999,
              background: status.live
                ? "rgba(52,230,160,.08)"
                : "rgba(255,255,255,.04)",
              border: `1px solid ${
                status.live
                  ? "rgba(52,230,160,.28)"
                  : "rgba(255,255,255,.1)"
              }`,
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                background: status.color,
              }}
            />
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: status.color,
                fontFamily: FONT_MONO,
              }}
            >
              {status.label}
            </span>
          </div>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            fontFamily: FONT_MONO,
            marginBottom: 5,
          }}
        >
          <span style={{ fontSize: 11.5, color: "#828ba3" }}>Budget</span>
          <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.txt }}>
            {fmt(budgetNum * 1e6)}{" "}
            <span style={{ color: COLORS.faint, fontSize: 11 }}>USDC</span>
          </span>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            fontFamily: FONT_MONO,
            marginBottom: 9,
          }}
        >
          <span style={{ fontSize: 11.5, color: "#828ba3" }}>Spent</span>
          <span style={{ fontSize: 14, fontWeight: 600, color: COLORS.spend }}>
            {fmt(stats.spent)}{" "}
            <span style={{ color: COLORS.faint, fontSize: 11 }}>
              {inflightNum > 0 ? `(+${fmt(stats.inflight)} in-flight)` : "USDC"}
            </span>
          </span>
        </div>

        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: "rgba(7,10,20,.8)",
            border: "1px solid rgba(255,255,255,.06)",
            overflow: "hidden",
            display: "flex",
          }}
        >
          <div
            style={{
              height: "100%",
              width: `${spentBarWidth.toFixed(1)}%`,
              background: "linear-gradient(90deg,#1fb8d4,#34d2e8)",
              boxShadow: "0 0 12px rgba(52,210,232,.5)",
              transition: "width .5s ease",
            }}
          />
          <div
            style={{
              height: "100%",
              width: `${inflightBarWidth.toFixed(1)}%`,
              background:
                "repeating-linear-gradient(90deg,rgba(52,210,232,.4) 0 4px,transparent 4px 8px)",
              transition: "width .5s ease",
            }}
          />
        </div>

        <div style={{ display: "flex", gap: 9, marginTop: 13 }}>
          <div
            style={{
              flex: 1,
              padding: 11,
              borderRadius: 11,
              background: "rgba(155,140,255,.06)",
              border: "1px solid rgba(155,140,255,.16)",
            }}
          >
            <div
              style={{
                fontFamily: FONT_MONO,
                fontSize: 23,
                fontWeight: 600,
                color: COLORS.authSoft,
                lineHeight: 1,
              }}
            >
              {stats.agentCount}
            </div>
            <div style={{ fontSize: 10.5, color: "#828ba3", marginTop: 4 }}>
              Agents spawned
            </div>
          </div>
          <div
            style={{
              flex: 1,
              padding: 11,
              borderRadius: 11,
              background: "rgba(52,210,232,.06)",
              border: "1px solid rgba(52,210,232,.16)",
            }}
          >
            <div
              style={{
                fontFamily: FONT_MONO,
                fontSize: 23,
                fontWeight: 600,
                color: COLORS.spendSoft,
                lineHeight: 1,
              }}
            >
              {stats.capabilityCount}
            </div>
            <div style={{ fontSize: 10.5, color: "#828ba3", marginTop: 4 }}>
              Capabilities acquired
            </div>
          </div>
        </div>
      </div>

      {/* Authority-model footnote */}
      <div
        style={{
          padding: "11px 13px",
          borderRadius: 12,
          background: "rgba(155,140,255,.05)",
          border: "1px solid rgba(155,140,255,.14)",
          display: "flex",
          gap: 9,
          alignItems: "flex-start",
        }}
      >
        <span style={{ color: COLORS.auth, fontSize: 13, marginTop: 1 }}>⛓</span>
        <p style={{ margin: 0, fontSize: 11, lineHeight: 1.5, color: "#8a92a8" }}>
          Root authority is an{" "}
          <span style={{ color: COLORS.authSoft, fontFamily: FONT_MONO }}>
            ERC-7715
          </span>{" "}
          grant signed in MetaMask. Sub-delegations use{" "}
          <span style={{ color: COLORS.authSoft, fontFamily: FONT_MONO }}>
            ERC-7710
          </span>
          ; spends settle over{" "}
          <span style={{ color: COLORS.spendSoft, fontFamily: FONT_MONO }}>
            x402
          </span>{" "}
          in USDC.
        </p>
      </div>
    </aside>
  );
}
