"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import type {
  Agent,
  Capability,
  Delegation,
  Transaction,
} from "@authorityos/shared";
import { GraphDetailPanel, type GraphSelection } from "./GraphDetailPanel";
import type { FailurePulse, SpendPulse, TradePulse } from "@/lib/useAuthorityGraph";

const KIND_ACCENT: Record<Agent["kind"], string> = {
  root: "#34d399",
  manager: "#7c5cff",
  specialist: "#60a5fa",
};

const SPEND_COLOR = "#f59e0b"; // matches tailwind `spend`
const REVOKE_COLOR = "#ef4444"; // matches tailwind `revoke`
const TRADE_COLOR = "#34d399"; // matches tailwind `active` — money paid to a peer agent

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

/** Deterministic layered layout: y by depth, x by order within depth. */
function layout(agents: Agent[]): Map<string, { x: number; y: number }> {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const byDepth = new Map<number, Agent[]>();
  for (const a of agents) {
    const d = depthOf(a, byId);
    (byDepth.get(d) ?? byDepth.set(d, []).get(d)!).push(a);
  }
  const pos = new Map<string, { x: number; y: number }>();
  const COL = 240;
  const ROW = 130;
  for (const [depth, row] of byDepth) {
    const width = (row.length - 1) * COL;
    row.forEach((a, i) => {
      pos.set(a.id, { x: i * COL - width / 2, y: depth * ROW });
    });
  }
  return pos;
}

function agentNode(
  agent: Agent,
  pos: { x: number; y: number },
  selected: boolean,
): Node {
  const accent = KIND_ACCENT[agent.kind];
  const dim = agent.status === "revoked";
  // Authority in flight: the spawn/teardown tx hasn't confirmed yet.
  const inFlight = agent.status === "spawning" || agent.status === "revoking";
  const remaining = (Number(agent.budget.remaining) / 1e6).toFixed(1);
  return {
    id: agent.id,
    position: pos,
    type: "default",
    // React Flow accepts a React node as the label.
    data: {
      label: (
        <div className="flex flex-col gap-0.5">
          <span className="font-medium">{agent.role}</span>
          <span className="text-[10px] text-slate-500">
            {agent.kind} · {remaining} USDC left
          </span>
        </div>
      ),
    },
    style: {
      background: "#121826",
      color: dim ? "#475569" : "#e2e8f0",
      border: `1px ${inFlight ? "dashed" : "solid"} ${dim ? "#1f2937" : accent}`,
      borderRadius: 12,
      padding: "8px 12px",
      width: 170,
      fontSize: 12,
      cursor: "pointer",
      opacity: dim ? 0.5 : inFlight ? 0.8 : 1,
      boxShadow: selected
        ? `0 0 0 2px ${accent}, 0 8px 24px #0008`
        : dim
          ? "none"
          : `0 0 0 1px ${accent}22, 0 8px 24px #0008`,
    },
  };
}

function delegationEdge(
  d: Delegation,
  selected: boolean,
  pulsing: boolean,
  failing: FailurePulse | null,
  trading: TradePulse | null,
): Edge {
  const revoked = d.status === "revoked";
  const pending = d.status === "pending";
  const stroke = failing
    ? REVOKE_COLOR
    : trading
      ? TRADE_COLOR
      : pulsing
        ? SPEND_COLOR
        : revoked
          ? REVOKE_COLOR
          : "#7c5cff";
  return {
    id: d.id,
    source: d.fromAgentId,
    target: d.toAgentId,
    animated: pending || pulsing || !!failing || !!trading,
    style: {
      stroke,
      strokeWidth: failing || trading ? 3.5 : pulsing ? 3 : selected ? 2.5 : 1.5,
      strokeDasharray: revoked && !failing ? "4 4" : undefined,
      opacity: revoked && !failing ? 0.4 : 1,
      transition: "stroke 0.2s, stroke-width 0.2s",
    },
    label: failing
      ? failing.code === "authority-revoked"
        ? "✕ authority revoked"
        : "✕ blocked by caveat"
      : trading
        ? `$ ${(Number(trading.amount) / 1e6).toFixed(2)} paid · sold work ↑`
        : pulsing
          ? `− ${(Number(d.budgetCap) / 1e6).toFixed(0)} USDC`
          : `${(Number(d.budgetCap) / 1e6).toFixed(0)} USDC`,
    labelStyle: {
      fill: failing
        ? REVOKE_COLOR
        : trading
          ? TRADE_COLOR
          : pulsing
            ? SPEND_COLOR
            : "#94a3b8",
      fontSize: 10,
      fontWeight: failing || trading ? 600 : undefined,
    },
    labelBgStyle: { fill: "#0b0f1a" },
  };
}

export function AuthorityGraph({
  missionId,
  agents,
  delegations,
  capabilities,
  transactions,
  lastSpend,
  lastFailure,
  lastTrade,
}: {
  missionId?: string;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
  lastSpend: SpendPulse | null;
  lastFailure: FailurePulse | null;
  lastTrade: TradePulse | null;
}) {
  const [selection, setSelection] = useState<GraphSelection | null>(null);
  const [pulsingEdgeId, setPulsingEdgeId] = useState<string | null>(null);
  const [failingEdge, setFailingEdge] = useState<{
    edgeId: string;
    pulse: FailurePulse;
  } | null>(null);
  const [tradingEdge, setTradingEdge] = useState<{
    edgeId: string;
    pulse: TradePulse;
  } | null>(null);

  // When a spend lands, pulse the active delegation edge feeding that agent.
  useEffect(() => {
    if (!lastSpend) return;
    const edge = [...delegations.values()].find(
      (d) => d.toAgentId === lastSpend.agentId && d.status !== "revoked",
    );
    if (!edge) return;
    setPulsingEdgeId(edge.id);
    const t = setTimeout(() => setPulsingEdgeId(null), 1400);
    return () => clearTimeout(t);
    // Re-run per distinct spend (seq), not on every delegation-map change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastSpend?.seq]);

  // When a purchase is refused, flash the inbound edge red (the rogue beat).
  // Held longer than the spend pulse — this is the moment the demo turns on.
  useEffect(() => {
    if (!lastFailure) return;
    const edge = [...delegations.values()].find(
      (d) => d.toAgentId === lastFailure.agentId,
    );
    if (!edge) return;
    setFailingEdge({ edgeId: edge.id, pulse: lastFailure });
    const t = setTimeout(() => setFailingEdge(null), 2600);
    return () => clearTimeout(t);
    // Re-run per distinct failure (seq), not on every delegation-map change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastFailure?.seq]);

  // When an agent pays a PEER agent (a work product bought on the marketplace),
  // pulse the org edge connecting buyer and seller green — money flowing along
  // the org chart, the agent-to-agent economy's visible beat.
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
      // Buyer and seller aren't direct neighbors (e.g. a sub-agent's product):
      // fall back to the seller's inbound authority edge.
      [...delegations.values()].find((d) => d.toAgentId === lastTrade.sellerAgentId);
    if (!edge) return;
    setTradingEdge({ edgeId: edge.id, pulse: lastTrade });
    const t = setTimeout(() => setTradingEdge(null), 2200);
    return () => clearTimeout(t);
    // Re-run per distinct trade (seq), not on every delegation-map change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastTrade?.seq]);

  const { nodes, edges } = useMemo(() => {
    const list = [...agents.values()];
    const pos = layout(list);
    const nodes = list.map((a) =>
      agentNode(
        a,
        pos.get(a.id) ?? { x: 0, y: 0 },
        selection?.kind === "node" && selection.id === a.id,
      ),
    );
    const edges = [...delegations.values()].map((d) =>
      delegationEdge(
        d,
        selection?.kind === "edge" && selection.id === d.id,
        pulsingEdgeId === d.id,
        failingEdge?.edgeId === d.id ? failingEdge.pulse : null,
        tradingEdge?.edgeId === d.id ? tradingEdge.pulse : null,
      ),
    );
    return { nodes, edges };
  }, [agents, delegations, selection, pulsingEdgeId, failingEdge, tradingEdge]);

  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-slate-600">
        Launch a mission to watch authority flow.
      </div>
    );
  }

  return (
    <>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        fitView
        fitViewOptions={{ padding: 0.3 }}
        proOptions={{ hideAttribution: false }}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        onNodeClick={(_, node) => setSelection({ kind: "node", id: node.id })}
        onEdgeClick={(_, edge) => setSelection({ kind: "edge", id: edge.id })}
        onPaneClick={() => setSelection(null)}
      >
        <Background color="#1f2937" gap={24} />
        <Controls showInteractive={false} className="!bg-panel !text-slate-300" />
      </ReactFlow>
      {selection && (
        <GraphDetailPanel
          selection={selection}
          missionId={missionId}
          agents={agents}
          delegations={delegations}
          capabilities={capabilities}
          transactions={transactions}
          onClose={() => setSelection(null)}
        />
      )}
    </>
  );
}
