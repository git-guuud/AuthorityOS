"use client";

import { useMemo, useState } from "react";
import type {
  Agent,
  Capability,
  Delegation,
  MissionReport,
  Transaction,
} from "@authorityos/shared";
import {
  artifactMarkdown,
  buildLedger,
  ledgerTotalSpent,
  resolveSources,
  type LedgerLine,
  type LedgerTxRef,
} from "@/lib/ledger";

/** Format a smallest-unit token amount (USDC 6dp) as a human USDC string. */
function usdc(amount: string): string {
  return `${(Number(amount) / 1e6).toFixed(2)} USDC`;
}

function short(hash: string): string {
  return `${hash.slice(0, 6)}…${hash.slice(-4)}`;
}

/** BaseScan link when the line settled on-chain; status/mocked badge otherwise. */
function LedgerTxBadge({ tx }: { tx: LedgerTxRef | null }) {
  if (!tx) return <span className="text-slate-600">—</span>;
  if (tx.explorerUrl && tx.hash) {
    return (
      <a
        href={tx.explorerUrl}
        target="_blank"
        rel="noreferrer"
        className="font-mono text-[10px] text-authority hover:underline"
      >
        {short(tx.hash)} ↗
      </a>
    );
  }
  return (
    <span className="font-mono text-[10px] text-slate-500">
      {tx.status}
      {tx.mocked && (
        <span className="ml-1 rounded bg-spend/15 px-1 text-[9px] uppercase text-spend">
          mocked
        </span>
      )}
    </span>
  );
}

/** Source citations under a report section: capability name → its settle tx. */
function SourceChips({
  capabilityIds,
  capabilities,
  agents,
  transactions,
}: {
  capabilityIds: string[];
  capabilities: Map<string, Capability>;
  agents: Map<string, Agent>;
  transactions: Map<string, Transaction>;
}) {
  const sources = resolveSources(capabilityIds, capabilities, agents, transactions);
  if (sources.length === 0) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      <span className="text-[9px] uppercase tracking-wider text-slate-600">
        Sources
      </span>
      {sources.map((s) => (
        <span
          key={s.id}
          className="flex items-center gap-1 rounded-full border border-edge bg-canvas px-2 py-0.5 text-[10px] text-slate-400"
        >
          {s.name}
          {s.tx?.explorerUrl && s.tx.hash && (
            <a
              href={s.tx.explorerUrl}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-authority hover:underline"
              title="The x402 settle that bought this data"
            >
              {short(s.tx.hash)} ↗
            </a>
          )}
        </span>
      ))}
    </div>
  );
}

function LedgerRow({ line }: { line: LedgerLine }) {
  const isSpend = line.kind === "spend";
  const blocked = isSpend && line.status === "failed";
  return (
    <li className="flex items-start gap-2.5 border-t border-edge/60 py-2 first:border-t-0">
      <span
        className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
          blocked ? "bg-revoke" : isSpend ? "bg-spend" : "bg-authority"
        }`}
      />
      <span className="min-w-0 flex-1">
        <span className="block text-[11px] text-slate-200">
          {isSpend
            ? line.capabilityName
            : `${line.fromRole} → ${line.toRole}`}
        </span>
        <span className="block text-[10px] text-slate-500">
          {isSpend
            ? line.sellerRole
              ? `x402 agent-to-agent · ${line.buyerRole} paid ${line.sellerRole}${blocked ? " · blocked" : ""}`
              : `x402 purchase · ${line.buyerRole}${blocked ? " · blocked by budget-cap caveat" : ""}`
            : `delegation · ${line.caveats.map((c) => c.type).join(", ") || "no caveats"} · ${line.status}`}
        </span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <span
          className={`font-mono text-[11px] ${
            blocked ? "text-revoke line-through" : isSpend ? "text-spend" : "text-slate-300"
          }`}
        >
          {isSpend ? usdc(line.price) : `cap ${usdc(line.cap)}`}
        </span>
        <LedgerTxBadge tx={line.tx} />
      </span>
    </li>
  );
}

/**
 * The mission artifact panel — the polished research report the institution
 * produced (the money shot), beside the cost & authority ledger that proves
 * how it was made: every delegation and every x402 spend as a line item, each
 * linking to BaseScan where a hash exists.
 */
export function ReportPanel({
  report,
  reportStatus,
  agents,
  delegations,
  capabilities,
  transactions,
  onClose,
}: {
  report: MissionReport | null;
  reportStatus: "idle" | "synthesizing" | "completed" | "failed";
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const ledger = useMemo(
    () => buildLedger(agents, delegations, capabilities, transactions),
    [agents, delegations, capabilities, transactions],
  );

  const markdown = useMemo(
    () =>
      report
        ? artifactMarkdown(report, ledger, capabilities, agents, transactions)
        : null,
    [report, ledger, capabilities, agents, transactions],
  );

  async function copyMarkdown() {
    if (!markdown) return;
    await navigator.clipboard.writeText(markdown);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  function downloadMarkdown() {
    if (!markdown || !report) return;
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${report.title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "mission-report"}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <aside className="flex w-[26rem] shrink-0 flex-col border-l border-edge bg-panel">
      <header className="flex items-center justify-between border-b border-edge px-5 py-3">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-400">
            Mission artifact
          </h2>
          {reportStatus === "synthesizing" && (
            <span className="flex items-center gap-1.5 text-[10px] text-authority">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-authority" />
              writing…
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {report && (
            <>
              <button
                onClick={copyMarkdown}
                className="rounded-md border border-edge px-2 py-1 text-[10px] text-slate-300 transition hover:border-authority hover:text-authority"
              >
                {copied ? "Copied ✓" : "Copy"}
              </button>
              <button
                onClick={downloadMarkdown}
                className="rounded-md border border-edge px-2 py-1 text-[10px] text-slate-300 transition hover:border-authority hover:text-authority"
              >
                Download .md
              </button>
            </>
          )}
          <button
            onClick={onClose}
            className="ml-1 text-slate-500 transition hover:text-slate-300"
            title="Hide artifact panel"
          >
            ✕
          </button>
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* ── The report (the artifact) ── */}
        {reportStatus === "synthesizing" && !report && (
          <div className="px-6 py-8">
            <div className="space-y-3">
              <div className="h-5 w-3/4 animate-pulse rounded bg-edge" />
              <div className="h-3 w-full animate-pulse rounded bg-edge/70" />
              <div className="h-3 w-5/6 animate-pulse rounded bg-edge/70" />
              <div className="h-3 w-2/3 animate-pulse rounded bg-edge/70" />
            </div>
            <p className="mt-6 text-xs text-slate-500">
              The Manager (Venice) is writing the research report from the data
              the institution purchased…
            </p>
          </div>
        )}

        {reportStatus === "failed" && !report && (
          <div className="px-6 py-8">
            <p className="text-xs text-revoke">
              Report synthesis failed — the mission&apos;s receipts below still
              stand.
            </p>
          </div>
        )}

        {report && (
          <article className="px-6 py-6">
            <h1 className="text-lg font-semibold leading-snug tracking-tight text-slate-100">
              {report.title}
            </h1>
            <p className="mt-3 border-l-2 border-authority/60 pl-3 text-[13px] leading-relaxed text-slate-300">
              {report.summary}
            </p>

            {report.sections.map((section, i) => (
              <section key={i} className="mt-6">
                <h3 className="text-[13px] font-semibold text-slate-200">
                  {section.heading}
                </h3>
                {section.body.split(/\n{2,}/).map((para, j) => (
                  <p
                    key={j}
                    className="mt-2 text-xs leading-relaxed text-slate-400"
                  >
                    {para}
                  </p>
                ))}
                <SourceChips
                  capabilityIds={section.sourceCapabilityIds}
                  capabilities={capabilities}
                  agents={agents}
                  transactions={transactions}
                />
              </section>
            ))}
          </article>
        )}

        {/* ── Cost & authority ledger (the receipts) ── */}
        {ledger.length > 0 && (
          <div className="border-t border-edge px-5 py-4">
            <div className="flex items-center justify-between">
              <h3 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                Cost &amp; authority ledger
              </h3>
              <span className="font-mono text-[11px] text-spend">
                {usdc(ledgerTotalSpent(ledger))} settled
              </span>
            </div>
            <ol className="mt-2">
              {ledger.map((line) => (
                <LedgerRow key={`${line.kind}:${line.id}`} line={line} />
              ))}
            </ol>
            <p className="mt-3 text-[10px] leading-relaxed text-slate-600">
              Every line is a real authority action: delegations are ERC-7710
              grants; purchases are x402 settles redeemed against them. Hashes
              link to BaseScan.
            </p>
          </div>
        )}
      </div>
    </aside>
  );
}
