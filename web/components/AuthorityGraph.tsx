"use client";

import { useMemo } from "react";
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import type { Agent, Delegation } from "@authorityos/shared";

const KIND_ACCENT: Record<Agent["kind"], string> = {
  root: "#34d399",
  manager: "#7c5cff",
  specialist: "#60a5fa",
};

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
): Node {
  const accent = KIND_ACCENT[agent.kind];
  const dim = agent.status === "revoked";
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
      border: `1px solid ${dim ? "#1f2937" : accent}`,
      borderRadius: 12,
      padding: "8px 12px",
      width: 170,
      fontSize: 12,
      opacity: dim ? 0.5 : 1,
      boxShadow: dim ? "none" : `0 0 0 1px ${accent}22, 0 8px 24px #0008`,
    },
  };
}

function delegationEdge(d: Delegation): Edge {
  const revoked = d.status === "revoked";
  const pending = d.status === "pending";
  return {
    id: d.id,
    source: d.fromAgentId,
    target: d.toAgentId,
    animated: pending,
    style: {
      stroke: revoked ? "#ef4444" : "#7c5cff",
      strokeWidth: 1.5,
      strokeDasharray: revoked ? "4 4" : undefined,
      opacity: revoked ? 0.4 : 1,
    },
    label: `${(Number(d.budgetCap) / 1e6).toFixed(0)} USDC`,
    labelStyle: { fill: "#94a3b8", fontSize: 10 },
    labelBgStyle: { fill: "#0b0f1a" },
  };
}

export function AuthorityGraph({
  agents,
  delegations,
}: {
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
}) {
  const { nodes, edges } = useMemo(() => {
    const list = [...agents.values()];
    const pos = layout(list);
    const nodes = list.map((a) =>
      agentNode(a, pos.get(a.id) ?? { x: 0, y: 0 }),
    );
    const edges = [...delegations.values()].map(delegationEdge);
    return { nodes, edges };
  }, [agents, delegations]);

  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-slate-600">
        Launch a mission to watch authority flow.
      </div>
    );
  }

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      fitView
      fitViewOptions={{ padding: 0.3 }}
      proOptions={{ hideAttribution: false }}
      nodesDraggable={false}
      nodesConnectable={false}
      elementsSelectable={false}
    >
      <Background color="#1f2937" gap={24} />
      <Controls showInteractive={false} className="!bg-panel !text-slate-300" />
    </ReactFlow>
  );
}
