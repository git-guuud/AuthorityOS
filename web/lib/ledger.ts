import type {
  Agent,
  Capability,
  Caveat,
  Delegation,
  MissionReport,
  Transaction,
} from "@authorityos/shared";

/**
 * Cost & authority ledger — the itemized receipts shown beside the report.
 *
 * Every line is either authority granted (a delegation: delegator → delegate,
 * cap, caveats) or authority spent (an x402 capability purchase). Each line
 * carries its underlying transaction so the UI can link straight to BaseScan
 * where a hash exists. Pure assembly from graph state — no fetching.
 */

/** The on-chain reference behind a ledger line (null when none was recorded). */
export interface LedgerTxRef {
  hash: string | null;
  explorerUrl: string | null;
  mocked: boolean;
  status: string;
}

export interface DelegationLine {
  kind: "delegation";
  /** Delegation id (stable React key). */
  id: string;
  at: string;
  fromRole: string;
  toRole: string;
  /** Budget cap encoded in the delegation (smallest token units). */
  cap: string;
  caveats: Caveat[];
  status: string;
  tx: LedgerTxRef | null;
}

export interface SpendLine {
  kind: "spend";
  /** Capability id (stable React key; also what report citations resolve to). */
  id: string;
  at: string;
  capabilityName: string;
  buyerRole: string;
  /**
   * Non-null marks an INTER-AGENT purchase: the role of the peer agent whose
   * work product this was — the settle paid that agent's own address.
   */
  sellerRole: string | null;
  /** Price paid (smallest token units). */
  price: string;
  status: string;
  tx: LedgerTxRef | null;
}

export type LedgerLine = DelegationLine | SpendLine;

function txRef(
  txId: string | null,
  transactions: ReadonlyMap<string, Transaction>,
): LedgerTxRef | null {
  if (!txId) return null;
  const tx = transactions.get(txId);
  if (!tx) return null;
  return {
    hash: tx.hash,
    explorerUrl: tx.explorerUrl,
    mocked: tx.mocked,
    status: tx.status,
  };
}

/**
 * Assemble the ledger from live graph state, ordered by creation time (ties
 * break on id so the order is stable). Failed purchases are included — a
 * blocked overspend is a receipt too (the caveat working).
 */
export function buildLedger(
  agents: ReadonlyMap<string, Agent>,
  delegations: ReadonlyMap<string, Delegation>,
  capabilities: ReadonlyMap<string, Capability>,
  transactions: ReadonlyMap<string, Transaction>,
): LedgerLine[] {
  const roleOf = (agentId: string) =>
    agents.get(agentId)?.role ?? `${agentId.slice(0, 8)}…`;

  const lines: LedgerLine[] = [];

  for (const d of delegations.values()) {
    lines.push({
      kind: "delegation",
      id: d.id,
      at: d.createdAt,
      fromRole: roleOf(d.fromAgentId),
      toRole: roleOf(d.toAgentId),
      cap: d.budgetCap,
      caveats: d.caveats,
      status: d.status,
      tx: txRef(d.creationTxId, transactions),
    });
  }

  for (const c of capabilities.values()) {
    lines.push({
      kind: "spend",
      id: c.id,
      at: c.createdAt,
      capabilityName: c.name,
      buyerRole: roleOf(c.ownerAgentId),
      sellerRole: c.sellerAgentId ? roleOf(c.sellerAgentId) : null,
      price: c.price,
      status: c.status,
      tx: txRef(c.paymentTxId, transactions),
    });
  }

  lines.sort((a, b) =>
    a.at === b.at ? a.id.localeCompare(b.id) : a.at.localeCompare(b.at),
  );
  return lines;
}

/** Total actually settled (acquired spends only), smallest token units. */
export function ledgerTotalSpent(lines: LedgerLine[]): string {
  let total = 0n;
  for (const l of lines) {
    if (l.kind === "spend" && l.status === "acquired") total += BigInt(l.price);
  }
  return total.toString();
}

// ─── Markdown export (the download/copy artifact) ─────────────────────────────

/** Format a smallest-unit token amount (USDC 6dp) as a human USDC string. */
function usdc(amount: string): string {
  return `${(Number(amount) / 1e6).toFixed(2)} USDC`;
}

/**
 * Resolve a section's cited capability ids to readable source lines:
 * "name (bought by X — tx link)". Used by both the markdown export and the
 * report panel's source chips.
 */
export function resolveSources(
  capabilityIds: string[],
  capabilities: ReadonlyMap<string, Capability>,
  agents: ReadonlyMap<string, Agent>,
  transactions: ReadonlyMap<string, Transaction>,
): Array<{ id: string; name: string; buyerRole: string; tx: LedgerTxRef | null }> {
  return capabilityIds.flatMap((id) => {
    const cap = capabilities.get(id);
    if (!cap) return [];
    return [
      {
        id,
        name: cap.name,
        buyerRole: agents.get(cap.ownerAgentId)?.role ?? "Unknown Agent",
        tx: txRef(cap.paymentTxId, transactions),
      },
    ];
  });
}

/** A generated image the report illustrates with, traced to its x402 settle. */
export interface ReportImage {
  /** Capability id it was bought as (React key + provenance). */
  id: string;
  /** Capability display name, e.g. "Venice image — cover illustration". */
  name: string;
  /** base64 `data:` URL of the generated Venice image. */
  url: string;
  /** The x402 settle that paid for it (one click from BaseScan). */
  tx: LedgerTxRef | null;
}

/**
 * Resolve the renderable images among a section's cited capability ids — a Venice
 * `image` capability carries its generated picture as a data URL. Used to
 * illustrate the report (per-section visuals) and the markdown export; each image
 * stays one click from the on-chain settle that bought it.
 */
export function resolveImages(
  capabilityIds: string[],
  capabilities: ReadonlyMap<string, Capability>,
  transactions: ReadonlyMap<string, Transaction>,
): ReportImage[] {
  return capabilityIds.flatMap((id) => {
    const cap = capabilities.get(id);
    if (!cap?.imageDataUrl) return [];
    return [
      { id, name: cap.name, url: cap.imageDataUrl, tx: txRef(cap.paymentTxId, transactions) },
    ];
  });
}

/**
 * Every generated image purchased in the mission, oldest first — the fallback
 * pool for a cover when the report's brain didn't explicitly cite an image in a
 * section (the artifact stays illustrated as long as ANY image was bought).
 */
export function missionImages(
  capabilities: ReadonlyMap<string, Capability>,
  transactions: ReadonlyMap<string, Transaction>,
): ReportImage[] {
  return [...capabilities.values()]
    .filter((c) => c.status === "acquired" && !!c.imageDataUrl)
    .sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.id.localeCompare(b.id)
        : a.createdAt.localeCompare(b.createdAt),
    )
    .map((c) => ({
      id: c.id,
      name: c.name,
      url: c.imageDataUrl!,
      tx: txRef(c.paymentTxId, transactions),
    }));
}

/**
 * The full downloadable artifact: the report plus the cost & authority ledger,
 * with explorer links inline — what a judge keeps after the graph dissolves.
 */
export function artifactMarkdown(
  report: MissionReport,
  ledger: LedgerLine[],
  capabilities: ReadonlyMap<string, Capability>,
  agents: ReadonlyMap<string, Agent>,
  transactions: ReadonlyMap<string, Transaction>,
): string {
  const out: string[] = [];
  out.push(`# ${report.title}`, "", report.summary, "");

  // Walk the deliverable's blocks in order: a `text` block is a section/caption,
  // an `image` block renders the generated picture it cites. Each block's `cites`
  // resolve to the x402 settles that bought the data — kept inline as links.
  const sourcesLine = (cites: string[] | undefined): void => {
    const sources = resolveSources(cites ?? [], capabilities, agents, transactions);
    if (sources.length === 0) return;
    out.push(
      "Sources: " +
        sources
          .map((s) => {
            const link =
              s.tx?.explorerUrl && s.tx.hash ? ` ([settle tx](${s.tx.explorerUrl}))` : "";
            return `${s.name}${link}`;
          })
          .join(" · "),
      "",
    );
  };

  for (const block of report.blocks) {
    if (block.type === "image") {
      const img = resolveImages([block.capabilityId], capabilities, transactions)[0];
      if (img) {
        out.push(`![${block.caption ?? img.name}](${img.url})`, "");
        if (block.caption) out.push(`*${block.caption}*`, "");
        else if (img.tx?.explorerUrl && img.tx.hash) {
          out.push(`*${img.name} — [settle tx](${img.tx.explorerUrl})*`, "");
        }
      } else if (block.caption) {
        out.push(`*${block.caption}*`, "");
      }
      sourcesLine(block.cites);
    } else {
      if (block.heading) out.push(`## ${block.heading}`, "");
      out.push(block.body, "");
      sourcesLine(block.cites);
    }
  }

  out.push("---", "", "## Cost & authority ledger", "");
  for (const line of ledger) {
    const link =
      line.tx?.explorerUrl && line.tx.hash ? ` — [tx](${line.tx.explorerUrl})` : "";
    if (line.kind === "delegation") {
      out.push(
        `- **Delegation** ${line.fromRole} → ${line.toRole} · cap ${usdc(line.cap)} · ${line.status}${link}`,
      );
    } else if (line.sellerRole) {
      out.push(
        `- **x402 agent-to-agent** ${line.capabilityName} · ${line.buyerRole} paid ${line.sellerRole} · ${usdc(line.price)} · ${line.status}${link}`,
      );
    } else {
      out.push(
        `- **x402 purchase** ${line.capabilityName} · ${line.buyerRole} · ${usdc(line.price)} · ${line.status}${link}`,
      );
    }
  }
  out.push("", `Total settled: ${usdc(ledgerTotalSpent(ledger))}`, "");
  return out.join("\n");
}
