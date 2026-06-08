"use client";

import type {
  Agent,
  Capability,
  Delegation,
  Transaction,
} from "@authorityos/shared";

/** Format a smallest-unit token amount (USDC 6dp) as a human USDC string. */
function usdc(amount: string): string {
  return `${(Number(amount) / 1e6).toFixed(2)} USDC`;
}

function short(addr: string | null): string {
  if (!addr) return "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

const AGENT_STATUS_COLOR: Record<Agent["status"], string> = {
  spawning: "text-spend",
  active: "text-active",
  working: "text-authority",
  idle: "text-slate-400",
  revoking: "text-revoke",
  revoked: "text-slate-500",
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <span className="text-slate-500">{label}</span>
      <span className="text-right text-slate-200">{children}</span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        {title}
      </h4>
      {children}
    </div>
  );
}

/** A clearly-labelled link to an on-chain tx, or why there isn't one yet. */
function TxLink({ tx }: { tx: Transaction | undefined }) {
  if (!tx) return <span className="text-slate-600">—</span>;
  if (tx.explorerUrl && tx.hash) {
    return (
      <a
        href={tx.explorerUrl}
        target="_blank"
        rel="noreferrer"
        className="font-mono text-authority hover:underline"
      >
        {short(tx.hash)} ↗
      </a>
    );
  }
  return (
    <span className="font-mono text-slate-400">
      {tx.status}
      {tx.mocked && (
        <span className="ml-1 rounded bg-spend/15 px-1 text-[9px] uppercase text-spend">
          mocked
        </span>
      )}
    </span>
  );
}

function AgentDetail({
  agent,
  capabilities,
}: {
  agent: Agent;
  capabilities: Map<string, Capability>;
}) {
  const { allocated, spent, remaining } = agent.budget;
  const pctSpent =
    Number(allocated) > 0 ? (Number(spent) / Number(allocated)) * 100 : 0;
  // Every capability this agent attempted, by owner — so a purchase blocked by
  // the budget-cap guardrail (status "failed") surfaces here too, not just the
  // acquired ones tracked in `capabilityIds`.
  const held = [...capabilities.values()].filter(
    (c) => c.ownerAgentId === agent.id,
  );

  return (
    <div className="flex flex-col gap-4 text-xs">
      <div>
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-slate-100">
            {agent.role}
          </span>
          <span className={`text-[11px] font-medium ${AGENT_STATUS_COLOR[agent.status]}`}>
            {agent.status}
          </span>
        </div>
        <p className="mt-0.5 text-[10px] uppercase tracking-wider text-slate-500">
          {agent.kind} agent
        </p>
      </div>

      <Section title="Budget">
        <Row label="Allocated">{usdc(allocated)}</Row>
        <Row label="Spent">{usdc(spent)}</Row>
        <Row label="Remaining">
          <span className="text-active">{usdc(remaining)}</span>
        </Row>
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-edge">
          <div
            className="h-full rounded-full bg-spend transition-all"
            style={{ width: `${Math.min(100, pctSpent)}%` }}
          />
        </div>
      </Section>

      <Section title={`Capabilities (${held.length})`}>
        {held.length === 0 ? (
          <p className="text-slate-600">None yet.</p>
        ) : (
          held.map((c) => (
            <div
              key={c.id}
              className="rounded-md border border-edge bg-canvas px-2 py-1.5"
            >
              <div className="flex items-center justify-between">
                <span className="text-slate-200">{c.name}</span>
                <span className="font-mono text-slate-400">{usdc(c.price)}</span>
              </div>
              <div className="mt-0.5 flex items-center justify-between text-[10px] text-slate-500">
                <span className="font-mono">{c.endpoint}</span>
                <span
                  className={
                    c.status === "acquired"
                      ? "text-active"
                      : c.status === "failed"
                        ? "text-revoke"
                        : "text-spend"
                  }
                >
                  {c.status}
                </span>
              </div>
            </div>
          ))
        )}
      </Section>

      <Section title="Identity">
        <Row label="Address">
          <span className="font-mono">{short(agent.address)}</span>
        </Row>
      </Section>
    </div>
  );
}

function DelegationDetail({
  delegation,
  agents,
  transactions,
}: {
  delegation: Delegation;
  agents: Map<string, Agent>;
  transactions: Map<string, Transaction>;
}) {
  const from = agents.get(delegation.fromAgentId);
  const to = agents.get(delegation.toAgentId);
  const creationTx = delegation.creationTxId
    ? transactions.get(delegation.creationTxId)
    : undefined;
  const revocationTx = delegation.revocationTxId
    ? transactions.get(delegation.revocationTxId)
    : undefined;

  return (
    <div className="flex flex-col gap-4 text-xs">
      <div>
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-slate-100">Delegation</span>
          <span className="text-[11px] font-medium text-authority">
            {delegation.status}
          </span>
        </div>
        <p className="mt-0.5 text-[11px] text-slate-400">
          {from?.role ?? "?"} <span className="text-slate-600">→</span>{" "}
          {to?.role ?? "?"}
        </p>
        <p className="mt-0.5 text-[10px] uppercase tracking-wider text-slate-500">
          ERC-7710 authority edge
        </p>
      </div>

      <Section title="Scope">
        <Row label="Budget cap">{usdc(delegation.budgetCap)}</Row>
      </Section>

      <Section title={`Caveats (${delegation.caveats.length})`}>
        {delegation.caveats.length === 0 ? (
          <p className="text-slate-600">None.</p>
        ) : (
          delegation.caveats.map((c, i) => (
            <div
              key={i}
              className="rounded-md border border-edge bg-canvas px-2 py-1.5"
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] uppercase text-authority">
                  {c.type}
                </span>
                <span className="font-mono text-slate-300">
                  {c.type === "budget-cap" ? usdc(c.value) : c.value}
                </span>
              </div>
              <p className="mt-0.5 text-[10px] text-slate-500">{c.description}</p>
            </div>
          ))
        )}
      </Section>

      <Section title="On-chain">
        <Row label="Creation tx">
          <TxLink tx={creationTx} />
        </Row>
        <Row label="Revocation tx">
          <TxLink tx={revocationTx} />
        </Row>
      </Section>
    </div>
  );
}

export interface GraphSelection {
  kind: "node" | "edge";
  id: string;
}

export function GraphDetailPanel({
  selection,
  agents,
  delegations,
  capabilities,
  transactions,
  onClose,
}: {
  selection: GraphSelection;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
  onClose: () => void;
}) {
  const agent =
    selection.kind === "node" ? agents.get(selection.id) : undefined;
  const delegation =
    selection.kind === "edge" ? delegations.get(selection.id) : undefined;

  if (!agent && !delegation) return null;

  return (
    <div className="absolute right-4 top-4 z-10 w-72 rounded-xl border border-edge bg-panel/95 p-4 shadow-2xl shadow-black/50 backdrop-blur">
      <button
        onClick={onClose}
        aria-label="Close details"
        className="absolute right-3 top-3 text-slate-500 transition hover:text-slate-200"
      >
        ✕
      </button>
      {agent && <AgentDetail agent={agent} capabilities={capabilities} />}
      {delegation && (
        <DelegationDetail
          delegation={delegation}
          agents={agents}
          transactions={transactions}
        />
      )}
    </div>
  );
}
