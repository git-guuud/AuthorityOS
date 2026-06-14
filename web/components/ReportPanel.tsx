"use client";

import { useMemo } from "react";
import type {
  Agent,
  Capability,
  Delegation,
  Mission,
  MissionReport,
  Transaction,
} from "@authorityos/shared";
import {
  artifactMarkdown,
  buildLedger,
  ledgerTotalSpent,
  resolveImages,
  resolveSources,
  type LedgerLine,
  type LedgerTxRef,
  type ReportImage,
} from "@/lib/ledger";
import { COLORS, FONT_MONO, PANEL_BG, PANEL_BORDER } from "@/lib/theme";
import { useToast } from "@/lib/toast";

type ReportStatus = "idle" | "synthesizing" | "completed" | "failed";

const fmt = (smallestUnits: string): string =>
  (Number(smallestUnits) / 1e6).toFixed(2);
const short = (hash: string): string => `${hash.slice(0, 6)}…${hash.slice(-4)}`;

/** Open BaseScan + toast for a settled tx; explain a mocked/blocked line otherwise. */
function useTxClick() {
  const { toast } = useToast();
  return (tx: LedgerTxRef | null, opts?: { blocked?: boolean }) => () => {
    if (tx?.explorerUrl && tx.hash) {
      window.open(tx.explorerUrl, "_blank", "noopener");
      toast("Opening BaseScan ↗", short(tx.hash));
    } else if (tx?.mocked) {
      toast("Signed in MetaMask", "no on-chain tx");
    } else if (opts?.blocked) {
      toast("Reverted by caveat enforcer");
    } else {
      toast("No transaction");
    }
  };
}

/** Per-section source citations: capability name → its x402 settle tx. */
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
  const onTx = useTxClick();
  const sources = resolveSources(
    capabilityIds,
    capabilities,
    agents,
    transactions,
  );
  if (sources.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 7,
        marginTop: 11,
        alignItems: "center",
      }}
    >
      <span
        style={{
          fontSize: 10.5,
          color: COLORS.faint,
          fontFamily: FONT_MONO,
          marginRight: 1,
        }}
      >
        source ›
      </span>
      {sources.map((s) => (
        <button
          key={s.id}
          onClick={onTx(s.tx)}
          title="x402 settle · view on BaseScan"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            padding: "4px 10px",
            borderRadius: 8,
            cursor: "pointer",
            background: "rgba(52,210,232,.08)",
            border: "1px solid rgba(52,210,232,.3)",
            color: "#aee9f4",
            fontFamily: FONT_MONO,
            fontSize: 11,
          }}
        >
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: "50%",
              background: COLORS.spend,
            }}
          />
          {s.name}
          {s.tx?.explorerUrl && s.tx.hash && (
            <span style={{ opacity: 0.55 }}>↗</span>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * A generated Venice image in the artifact (cover hero or a per-section visual).
 * Clicking it opens the x402 settle that bought it — the illustration is itself a
 * receipt. `objectFit: contain` shows the whole generated picture; a tiny mock
 * (1×1) image just renders the framed slot over the dark backdrop.
 */
function ReportFigure({
  image,
  cover,
  onClick,
}: {
  image: ReportImage;
  cover?: boolean;
  onClick: () => void;
}) {
  const linked = !!(image.tx?.explorerUrl && image.tx.hash);
  return (
    <figure style={{ margin: cover ? "20px 0 6px" : "14px 0 2px" }}>
      <button
        onClick={onClick}
        title={linked ? "Venice image · x402 settle · view on BaseScan" : "Venice image"}
        style={{
          display: "block",
          width: "100%",
          padding: 0,
          border: "1px solid rgba(52,210,232,.22)",
          borderRadius: 12,
          overflow: "hidden",
          cursor: linked ? "pointer" : "default",
          background:
            "linear-gradient(180deg, rgba(52,210,232,.06), rgba(7,10,20,.55))",
          lineHeight: 0,
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={image.url}
          alt={image.name}
          style={{
            width: "100%",
            height: cover ? 300 : 220,
            objectFit: "contain",
            display: "block",
            background: "#070a14",
          }}
        />
      </button>
      <figcaption
        style={{
          marginTop: 7,
          display: "flex",
          alignItems: "center",
          gap: 7,
          fontSize: 11,
          color: COLORS.faint,
          fontFamily: FONT_MONO,
        }}
      >
        <span aria-hidden>🖼</span>
        <span>{image.name}</span>
        {linked && <span style={{ opacity: 0.7 }}>· x402 settle ↗</span>}
      </figcaption>
    </figure>
  );
}

/** Visual treatment for one ledger row, derived from its live status. */
function ledgerRowVisual(
  line: LedgerLine,
  fromKind: Agent["kind"] | undefined,
): {
  kindLabel: string;
  route: string;
  desc: string;
  amount: string;
  marker: string;
  glow: string;
  amtColor: string;
  descColor: string;
  strike: boolean;
  tag: string;
  tagBg: string;
  tagFg: string;
  tagBorder: string;
} {
  if (line.kind === "delegation") {
    const revoked = line.status === "revoked";
    const isRoot = fromKind === "root";
    let tag = line.tx?.hash ? short(line.tx.hash) : line.status;
    let tagBg = "rgba(155,140,255,.1)",
      tagBorder = "rgba(155,140,255,.28)";
    let tagFg: string = COLORS.authSoft;
    if (line.tx?.mocked || (!line.tx && isRoot)) {
      tag = "mocked";
      tagBg = "rgba(255,255,255,.05)";
      tagFg = COLORS.dim;
      tagBorder = "rgba(255,255,255,.14)";
    }
    if (revoked) {
      tag = "revoked";
      tagBg = "rgba(255,93,115,.1)";
      tagFg = COLORS.blocked;
      tagBorder = "rgba(255,93,115,.3)";
    }
    return {
      kindLabel: isRoot ? "ERC-7715" : "ERC-7710",
      route: `${line.fromRole} → ${line.toRole}`,
      desc: isRoot ? "Root authority grant" : "Authority delegated",
      amount: `cap ${fmt(line.cap)}`,
      marker: revoked ? COLORS.blocked : COLORS.auth,
      glow: revoked ? "rgba(255,93,115,.6)" : "rgba(155,140,255,.6)",
      amtColor: revoked ? COLORS.faint : COLORS.authSoft,
      descColor: revoked ? COLORS.faint : "#aeb6ca",
      strike: revoked,
      tag,
      tagBg,
      tagFg,
      tagBorder,
    };
  }
  // spend
  const blocked = line.status === "failed";
  const settling = line.status === "purchasing";
  let tag = "settled",
    tagBg = "rgba(52,230,160,.1)",
    tagBorder = "rgba(52,230,160,.3)";
  let tagFg: string = COLORS.active;
  if (settling) {
    tag = "settling…";
    tagBg = "rgba(52,210,232,.1)";
    tagFg = COLORS.spendSoft;
    tagBorder = "rgba(52,210,232,.3)";
  }
  if (blocked) {
    tag = "blocked";
    tagBg = "rgba(255,93,115,.12)";
    tagFg = COLORS.blocked;
    tagBorder = "rgba(255,93,115,.35)";
  }
  return {
    kindLabel: blocked ? "✕ blocked" : "x402 settle",
    route: line.sellerRole
      ? `${line.buyerRole} → ${line.sellerRole}`
      : `${line.buyerRole} pays`,
    desc: line.capabilityName,
    amount: fmt(line.price),
    marker: blocked ? COLORS.blocked : COLORS.spend,
    glow: blocked ? "rgba(255,93,115,.6)" : "rgba(52,210,232,.6)",
    amtColor: blocked ? COLORS.blocked : COLORS.spendSoft,
    descColor: blocked ? COLORS.blocked : "#aeb6ca",
    strike: blocked,
    tag,
    tagBg,
    tagFg,
    tagBorder,
  };
}

function LedgerRow({
  line,
  agentId,
  hovered,
  onTx,
  setHover,
  fromKind,
}: {
  line: LedgerLine;
  agentId: string | null;
  hovered: boolean;
  onTx: () => void;
  setHover: (id: string | null) => void;
  fromKind: Agent["kind"] | undefined;
}) {
  const v = ledgerRowVisual(line, fromKind);
  return (
    <button
      onClick={onTx}
      onMouseEnter={() => setHover(agentId)}
      onMouseLeave={() => setHover(null)}
      style={{
        width: "100%",
        textAlign: "left",
        display: "flex",
        alignItems: "center",
        gap: 12,
        padding: "10px 16px",
        cursor: "pointer",
        border: "none",
        borderTop: "1px solid rgba(255,255,255,.05)",
        background: hovered ? "rgba(155,140,255,.07)" : "transparent",
      }}
    >
      <span
        style={{
          flex: "0 0 auto",
          width: 9,
          height: 9,
          borderRadius: 3,
          background: v.marker,
          boxShadow: `0 0 8px ${v.glow}`,
        }}
      />
      <span
        style={{
          flex: "0 0 132px",
          display: "flex",
          flexDirection: "column",
          gap: 1,
        }}
      >
        <span
          style={{
            fontSize: 10,
            color: COLORS.faint,
            fontFamily: FONT_MONO,
            letterSpacing: ".3px",
            textTransform: "uppercase",
          }}
        >
          {v.kindLabel}
        </span>
        <span
          style={{
            fontSize: 12,
            color: "#aeb6ca",
            fontFamily: FONT_MONO,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {v.route}
        </span>
      </span>
      <span
        style={{
          flex: "1 1 auto",
          minWidth: 0,
          fontSize: 12.5,
          color: v.descColor,
          textDecoration: v.strike ? "line-through" : "none",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
        }}
      >
        {v.desc}
      </span>
      <span
        style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 9 }}
      >
        <span
          style={{
            fontSize: 12.5,
            fontWeight: 600,
            fontFamily: FONT_MONO,
            color: v.amtColor,
            textDecoration: v.strike ? "line-through" : "none",
          }}
        >
          {v.amount}
        </span>
        <span
          style={{
            fontSize: 10,
            padding: "2px 7px",
            borderRadius: 6,
            fontFamily: FONT_MONO,
            background: v.tagBg,
            color: v.tagFg,
            border: `1px solid ${v.tagBorder}`,
          }}
        >
          {v.tag}
        </span>
      </span>
    </button>
  );
}

/**
 * Mission Artifact — the center column. The polished research report the
 * institution produced (idle empty-state → acquiring skeleton → the report
 * itself), with the cost & authority ledger beneath it: every delegation and
 * every x402 spend as a line item, each linking to BaseScan where a hash exists.
 */
export function ReportPanel({
  mission,
  report,
  reportStatus,
  agents,
  delegations,
  capabilities,
  transactions,
  hover,
  setHover,
}: {
  mission: Mission | null;
  report: MissionReport | null;
  reportStatus: ReportStatus;
  agents: Map<string, Agent>;
  delegations: Map<string, Delegation>;
  capabilities: Map<string, Capability>;
  transactions: Map<string, Transaction>;
  hover: string | null;
  setHover: (id: string | null) => void;
}) {
  const { toast } = useToast();
  const onTx = useTxClick();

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
  const isActive = mission != null;
  const showReport = report != null;
  // A failure is loud here whether the report synthesis failed or the whole
  // mission did — either way the center stops shimmering and says so plainly.
  const failed =
    !showReport && (reportStatus === "failed" || mission?.status === "failed");
  const acquiring = isActive && !showReport && !failed;

  async function copyMarkdown() {
    if (!markdown) {
      toast("No report yet");
      return;
    }
    try {
      await navigator.clipboard.writeText(markdown);
    } catch {
      /* clipboard unavailable */
    }
    toast("Report copied", "research_report.md");
  }
  function downloadMarkdown() {
    if (!markdown || !report) {
      toast("No report yet");
      return;
    }
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${report.title.replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() || "mission-report"}.md`;
    a.click();
    URL.revokeObjectURL(url);
    toast("Downloading .md", "research_report.md");
  }

  const exportColor = showReport ? "#c3cadb" : COLORS.faint;
  const settledTotal = fmt(ledgerTotalSpent(ledger));

  return (
    <main
      style={{
        flex: "1 1 auto",
        minWidth: 0,
        display: "flex",
        flexDirection: "column",
        borderRadius: 14,
        background:
          "linear-gradient(180deg, rgba(255,255,255,.045), rgba(255,255,255,.015))",
        border: PANEL_BORDER,
        backdropFilter: "blur(14px)",
        overflow: "hidden",
      }}
    >
      {/* header */}
      <div
        style={{
          flex: "0 0 auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          padding: "13px 18px",
          borderBottom: "1px solid rgba(255,255,255,.07)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            minWidth: 0,
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 600, color: "#c3cadb" }}>
            Mission Artifact
          </span>
          {isActive && (
            <span
              style={{
                fontSize: 11,
                color: COLORS.faint,
                fontFamily: FONT_MONO,
                whiteSpace: "nowrap",
              }}
            >
              research_report.md
            </span>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, flex: "0 0 auto" }}>
          <button
            onClick={copyMarkdown}
            style={{
              padding: "6px 12px",
              borderRadius: 9,
              cursor: "pointer",
              background: "rgba(255,255,255,.05)",
              border: "1px solid rgba(255,255,255,.12)",
              color: exportColor,
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            Copy
          </button>
          <button
            onClick={downloadMarkdown}
            style={{
              padding: "6px 12px",
              borderRadius: 9,
              cursor: "pointer",
              background: "rgba(255,255,255,.05)",
              border: "1px solid rgba(255,255,255,.12)",
              color: exportColor,
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            Download .md
          </button>
        </div>
      </div>

      {/* body */}
      <div
        className="scroll"
        style={{
          flex: "1 1 auto",
          minHeight: 0,
          overflowY: "auto",
          padding: "22px 26px 26px",
        }}
      >
        {/* idle empty state */}
        {!isActive && (
          <div
            style={{
              height: "100%",
              minHeight: 380,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              textAlign: "center",
              gap: 14,
            }}
          >
            <div
              style={{
                width: 62,
                height: 62,
                borderRadius: 16,
                display: "grid",
                placeItems: "center",
                background:
                  "radial-gradient(120% 120% at 30% 0%, rgba(155,140,255,.18), rgba(52,210,232,.06)),#0b1020",
                border: "1px solid rgba(255,255,255,.09)",
                opacity: 0.85,
              }}
            >
              <svg width="30" height="30" viewBox="0 0 20 20" fill="none">
                <line x1="10" y1="4" x2="5" y2="14" stroke="#5c647a" strokeWidth="1.3" />
                <line x1="10" y1="4" x2="15" y2="14" stroke="#5c647a" strokeWidth="1.3" />
                <circle cx="10" cy="4" r="2.3" fill="#6b7388" />
                <circle cx="5" cy="14.5" r="2" fill="#4a5168" />
                <circle cx="15" cy="14.5" r="2" fill="#4a5168" />
              </svg>
            </div>
            <div>
              <div style={{ fontSize: 17, fontWeight: 600, color: "#c3cadb" }}>
                No active mission
              </div>
              <p
                style={{
                  margin: "7px auto 0",
                  maxWidth: 340,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color: "#6b7388",
                }}
              >
                Set a goal and budget, then launch. A manager agent will spin up
                an institution, delegate scoped spending authority, buy data, and
                write a report — then dissolve.
              </p>
            </div>
          </div>
        )}

        {/* acquiring skeleton */}
        {acquiring && (
          <div>
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 9,
                padding: "6px 13px",
                borderRadius: 999,
                background: "rgba(52,210,232,.08)",
                border: "1px solid rgba(52,210,232,.25)",
                marginBottom: 20,
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: COLORS.spend,
                  animation: "caretblink 1s ease-in-out infinite",
                }}
              />
              <span
                style={{
                  fontSize: 12,
                  color: COLORS.spendSoft,
                  fontFamily: FONT_MONO,
                }}
              >
                {reportStatus === "synthesizing"
                  ? "Manager writing report from purchased data…"
                  : "Manager acquiring datasets via x402…"}
              </span>
            </div>
            {[62, 96, 88, 91].map((w, i) => (
              <div
                key={i}
                style={{
                  height: i === 0 ? 30 : 13,
                  width: `${w}%`,
                  borderRadius: i === 0 ? 8 : 6,
                  marginBottom: i === 0 ? 20 : 11,
                  background:
                    "linear-gradient(90deg,rgba(255,255,255,.05) 25%,rgba(255,255,255,.11) 50%,rgba(255,255,255,.05) 75%)",
                  backgroundSize: "200% 100%",
                  animation: "shimmer 1.4s linear infinite",
                }}
              />
            ))}
          </div>
        )}

        {/* failed */}
        {failed && (
          <div
            style={{
              minHeight: 380,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              textAlign: "center",
              gap: 14,
            }}
          >
            <div
              style={{
                width: 62,
                height: 62,
                borderRadius: 16,
                display: "grid",
                placeItems: "center",
                background:
                  "radial-gradient(120% 120% at 30% 0%, rgba(255,93,115,.22), rgba(255,93,115,.05)),#1a0e14",
                border: "1px solid rgba(255,93,115,.4)",
                boxShadow: "0 0 26px rgba(255,93,115,.2)",
              }}
            >
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
                <line x1="7" y1="7" x2="17" y2="17" stroke="#ff5d73" strokeWidth="2.2" strokeLinecap="round" />
                <line x1="17" y1="7" x2="7" y2="17" stroke="#ff5d73" strokeWidth="2.2" strokeLinecap="round" />
              </svg>
            </div>
            <div>
              <div
                style={{ fontSize: 18, fontWeight: 700, color: COLORS.blocked }}
              >
                Mission failed
              </div>
              <p
                style={{
                  margin: "8px auto 0",
                  maxWidth: 360,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color: "#b08792",
                }}
              >
                {reportStatus === "failed"
                  ? "Report synthesis failed — the institution couldn't produce its artifact."
                  : "The institution couldn't complete this goal and was torn down."}{" "}
                Any authority actions it took are receipted below, and the run is
                in the authority history.
              </p>
            </div>
          </div>
        )}

        {/* report */}
        {showReport && report && (
          <article>
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                padding: "4px 11px",
                borderRadius: 999,
                background: "rgba(52,230,160,.08)",
                border: "1px solid rgba(52,230,160,.25)",
                marginBottom: 14,
              }}
            >
              <span
                style={{
                  fontSize: 10.5,
                  fontWeight: 600,
                  color: "#9af0cf",
                  fontFamily: FONT_MONO,
                  letterSpacing: ".4px",
                }}
              >
                {reportStatus === "synthesizing"
                  ? "● DRAFT · writing…"
                  : `● COMPLETE · ${report.blocks.length} ${report.blocks.length === 1 ? "block" : "blocks"}`}
              </span>
            </div>
            <h1
              style={{
                margin: 0,
                fontSize: 29,
                fontWeight: 700,
                lineHeight: 1.15,
                letterSpacing: "-.4px",
                textWrap: "balance",
              }}
            >
              {report.title}
            </h1>
            <p
              style={{
                margin: "14px 0 0",
                fontSize: 14,
                lineHeight: 1.65,
                color: "#b3bacd",
                maxWidth: "62ch",
              }}
            >
              {report.summary}
            </p>

            <div
              style={{
                height: 1,
                background:
                  "linear-gradient(90deg,rgba(255,255,255,.12),transparent)",
                margin: "22px 0",
              }}
            />

            {/* The deliverable, block by block, in compose order: text blocks are
                sections/captions; image blocks render the generated picture they
                cite (the first block gets the larger hero treatment). A comic is
                just a run of image blocks; a report a run of text blocks. */}
            {report.blocks.map((block, i) => {
              if (block.type === "image") {
                const img = resolveImages(
                  [block.capabilityId],
                  capabilities,
                  transactions,
                )[0];
                return (
                  <section key={i} style={{ marginBottom: 24 }}>
                    {img ? (
                      <ReportFigure
                        image={block.caption ? { ...img, name: block.caption } : img}
                        cover={i === 0}
                        onClick={onTx(img.tx)}
                      />
                    ) : (
                      block.caption && (
                        <p
                          style={{
                            margin: 0,
                            fontSize: 13.5,
                            lineHeight: 1.68,
                            color: "#aeb6ca",
                          }}
                        >
                          {block.caption}
                        </p>
                      )
                    )}
                    <SourceChips
                      capabilityIds={block.cites ?? []}
                      capabilities={capabilities}
                      agents={agents}
                      transactions={transactions}
                    />
                  </section>
                );
              }
              return (
                <section key={i} style={{ marginBottom: 24 }}>
                  {block.heading && (
                    <h2
                      style={{
                        margin: "0 0 9px",
                        fontSize: 16.5,
                        fontWeight: 600,
                        color: COLORS.txt,
                        letterSpacing: "-.2px",
                      }}
                    >
                      {block.heading}
                    </h2>
                  )}
                  {block.body.split(/\n{2,}/).map((para, j) => (
                    <p
                      key={j}
                      style={{
                        margin: j === 0 ? 0 : "8px 0 0",
                        fontSize: 13.5,
                        lineHeight: 1.68,
                        color: "#aeb6ca",
                        maxWidth: "64ch",
                      }}
                    >
                      {para}
                    </p>
                  ))}
                  <SourceChips
                    capabilityIds={block.cites ?? []}
                    capabilities={capabilities}
                    agents={agents}
                    transactions={transactions}
                  />
                </section>
              );
            })}
          </article>
        )}

        {/* cost & authority ledger */}
        {isActive && ledger.length > 0 && (
          <div
            style={{
              marginTop: 26,
              borderRadius: 14,
              border: "1px solid rgba(255,255,255,.09)",
              background: "rgba(7,10,20,.45)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "13px 16px",
                borderBottom: "1px solid rgba(255,255,255,.07)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
                <span
                  style={{ fontSize: 13, fontWeight: 600, color: COLORS.txt }}
                >
                  Cost &amp; authority ledger
                </span>
                <span
                  style={{
                    fontSize: 11,
                    color: COLORS.faint,
                    fontFamily: FONT_MONO,
                  }}
                >
                  {ledger.length} entries
                </span>
              </div>
              <div
                style={{ display: "flex", alignItems: "baseline", gap: 7 }}
              >
                <span
                  style={{
                    fontSize: 10.5,
                    color: "#828ba3",
                    fontFamily: FONT_MONO,
                    letterSpacing: ".4px",
                    textTransform: "uppercase",
                  }}
                >
                  Settled
                </span>
                <span
                  style={{
                    fontSize: 16,
                    fontWeight: 600,
                    color: COLORS.active,
                    fontFamily: FONT_MONO,
                  }}
                >
                  {settledTotal}{" "}
                  <span style={{ fontSize: 11, color: COLORS.faint }}>USDC</span>
                </span>
              </div>
            </div>
            {ledger.map((line) => {
              const agentId =
                line.kind === "spend"
                  ? (capabilities.get(line.id)?.ownerAgentId ?? null)
                  : (delegations.get(line.id)?.toAgentId ?? null);
              const fromKind =
                line.kind === "delegation"
                  ? agents.get(delegations.get(line.id)?.fromAgentId ?? "")
                      ?.kind
                  : undefined;
              return (
                <LedgerRow
                  key={`${line.kind}:${line.id}`}
                  line={line}
                  agentId={agentId}
                  fromKind={fromKind}
                  hovered={!!agentId && hover === agentId}
                  setHover={setHover}
                  onTx={onTx(line.tx, {
                    blocked: line.kind === "spend" && line.status === "failed",
                  })}
                />
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
