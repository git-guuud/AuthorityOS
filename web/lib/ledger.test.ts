import { describe, expect, it } from "vitest";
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
} from "./ledger";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const AT = "2026-06-11T00:00:00.000Z";

function agent(p: Partial<Agent> & Pick<Agent, "id" | "role">): Agent {
  return {
    missionId: "m1",
    kind: "specialist",
    status: "working",
    address: "0x2222222222222222222222222222222222222222",
    parentId: null,
    budget: { allocated: "0", spent: "0", remaining: "0" },
    capabilityIds: [],
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function delegation(
  p: Partial<Delegation> & Pick<Delegation, "id" | "fromAgentId" | "toAgentId">,
): Delegation {
  return {
    missionId: "m1",
    status: "active",
    budgetCap: "10000000",
    caveats: [{ type: "budget-cap", description: "cap", value: "10000000" }],
    delegationRef: null,
    creationTxId: null,
    revocationTxId: null,
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function capability(
  p: Partial<Capability> & Pick<Capability, "id" | "ownerAgentId">,
): Capability {
  return {
    missionId: "m1",
    name: "Premium Trend Data Feed",
    endpoint: "http://seller.test/capabilities/trend-data",
    sellerAgentId: null,
    price: "500000",
    status: "acquired",
    failure: null,
    paymentTxId: null,
    createdAt: AT,
    ...p,
  };
}

function transaction(p: Partial<Transaction> & Pick<Transaction, "id">): Transaction {
  return {
    missionId: "m1",
    kind: "x402-payment",
    status: "confirmed",
    hash: "0xabcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
    explorerUrl: "https://sepolia.basescan.org/tx/0xabc",
    mocked: false,
    createdAt: AT,
    updatedAt: AT,
    ...p,
  };
}

function maps() {
  const agents = new Map<string, Agent>([
    ["a_root", agent({ id: "a_root", role: "Smart Account", kind: "root" })],
    ["a_mgr", agent({ id: "a_mgr", role: "Manager Agent", kind: "manager" })],
    ["a_res", agent({ id: "a_res", role: "Research Agent" })],
  ]);
  const delegations = new Map<string, Delegation>([
    [
      "d1",
      delegation({
        id: "d1",
        fromAgentId: "a_root",
        toAgentId: "a_mgr",
        budgetCap: "20000000",
        creationTxId: "tx_d1",
        createdAt: "2026-06-11T00:00:01.000Z",
      }),
    ],
    [
      "d2",
      delegation({
        id: "d2",
        fromAgentId: "a_mgr",
        toAgentId: "a_res",
        createdAt: "2026-06-11T00:00:02.000Z",
      }),
    ],
  ]);
  const capabilities = new Map<string, Capability>([
    [
      "c1",
      capability({
        id: "c1",
        ownerAgentId: "a_res",
        paymentTxId: "tx_c1",
        createdAt: "2026-06-11T00:00:03.000Z",
      }),
    ],
    [
      "c2",
      capability({
        id: "c2",
        ownerAgentId: "a_res",
        name: "Overpriced Oracle",
        price: "99000000",
        status: "failed",
        createdAt: "2026-06-11T00:00:04.000Z",
      }),
    ],
  ]);
  const transactions = new Map<string, Transaction>([
    ["tx_d1", transaction({ id: "tx_d1", kind: "delegation", hash: null, explorerUrl: null, mocked: true })],
    ["tx_c1", transaction({ id: "tx_c1" })],
  ]);
  return { agents, delegations, capabilities, transactions };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("buildLedger", () => {
  it("assembles delegation + spend lines in creation order with resolved roles and txs", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    const ledger = buildLedger(agents, delegations, capabilities, transactions);

    expect(ledger.map((l) => [l.kind, l.id])).toEqual([
      ["delegation", "d1"],
      ["delegation", "d2"],
      ["spend", "c1"],
      ["spend", "c2"],
    ]);

    const d1 = ledger[0]!;
    if (d1.kind !== "delegation") throw new Error("expected delegation line");
    expect(d1.fromRole).toBe("Smart Account");
    expect(d1.toRole).toBe("Manager Agent");
    expect(d1.cap).toBe("20000000");
    expect(d1.caveats[0]!.type).toBe("budget-cap");
    // Its creation tx is hash-less (off-chain ERC-7710 signature) but present.
    expect(d1.tx).toMatchObject({ hash: null, mocked: true });

    const c1 = ledger[2]!;
    if (c1.kind !== "spend") throw new Error("expected spend line");
    expect(c1.buyerRole).toBe("Research Agent");
    expect(c1.tx?.explorerUrl).toBe("https://sepolia.basescan.org/tx/0xabc");
  });

  it("includes a budget-blocked purchase as a failed line (a receipt of the caveat working)", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    const ledger = buildLedger(agents, delegations, capabilities, transactions);
    const blocked = ledger.find((l) => l.kind === "spend" && l.status === "failed")!;
    expect(blocked.id).toBe("c2");
    expect(blocked.tx).toBeNull(); // nothing was settled
  });

  it("totals only the spends that actually settled", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    const ledger = buildLedger(agents, delegations, capabilities, transactions);
    // c1 acquired (0.50), c2 failed (99 — excluded).
    expect(ledgerTotalSpent(ledger)).toBe("500000");
  });

  it("labels an inter-agent purchase with the selling agent's role", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    capabilities.set(
      "c3",
      capability({
        id: "c3",
        ownerAgentId: "a_mgr",
        sellerAgentId: "a_res",
        name: "Research Agent — findings",
        price: "100000",
        paymentTxId: "tx_c1",
        createdAt: "2026-06-11T00:00:05.000Z",
      }),
    );
    const ledger = buildLedger(agents, delegations, capabilities, transactions);
    const trade = ledger.find((l) => l.id === "c3")!;
    if (trade.kind !== "spend") throw new Error("expected spend line");
    expect(trade.buyerRole).toBe("Manager Agent");
    expect(trade.sellerRole).toBe("Research Agent");
    // External purchases stay sellerless.
    const external = ledger.find((l) => l.id === "c1")!;
    if (external.kind !== "spend") throw new Error("expected spend line");
    expect(external.sellerRole).toBeNull();
  });
});

describe("resolveSources", () => {
  it("resolves citation ids to capability name, buyer and settle tx", () => {
    const { agents, capabilities, transactions } = maps();
    const sources = resolveSources(["c1", "ghost"], capabilities, agents, transactions);
    expect(sources).toHaveLength(1); // unknown ids dropped
    expect(sources[0]).toMatchObject({
      id: "c1",
      name: "Premium Trend Data Feed",
      buyerRole: "Research Agent",
    });
    expect(sources[0]!.tx?.explorerUrl).toContain("basescan");
  });
});

describe("artifactMarkdown", () => {
  it("renders the report with source links and the full ledger", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    const ledger = buildLedger(agents, delegations, capabilities, transactions);
    const report: MissionReport = {
      missionId: "m1",
      authorAgentId: "a_mgr",
      title: "NFT Gaming Market 2026",
      summary: "Findings from purchased live data.",
      sections: [
        {
          heading: "Trends",
          body: "BTC momentum is positive.",
          sourceCapabilityIds: ["c1"],
        },
      ],
      createdAt: AT,
    };

    const md = artifactMarkdown(report, ledger, capabilities, agents, transactions);

    expect(md).toContain("# NFT Gaming Market 2026");
    expect(md).toContain("## Trends");
    // The section's citation links to the x402 settle that bought the data.
    expect(md).toContain(
      "Sources: Premium Trend Data Feed ([settle tx](https://sepolia.basescan.org/tx/0xabc))",
    );
    // The ledger itemizes authority granted and spent, with totals.
    expect(md).toContain("## Cost & authority ledger");
    expect(md).toContain("**Delegation** Smart Account → Manager Agent · cap 20.00 USDC");
    expect(md).toContain("**x402 purchase** Premium Trend Data Feed · Research Agent · 0.50 USDC · acquired — [tx](https://sepolia.basescan.org/tx/0xabc)");
    expect(md).toContain("**x402 purchase** Overpriced Oracle · Research Agent · 99.00 USDC · failed");
    expect(md).toContain("Total settled: 0.50 USDC");
  });

  it("labels inter-agent purchases distinctly (the agent-to-agent economy)", () => {
    const { agents, delegations, capabilities, transactions } = maps();
    capabilities.set(
      "c3",
      capability({
        id: "c3",
        ownerAgentId: "a_mgr",
        sellerAgentId: "a_res",
        name: "Research Agent — findings",
        price: "100000",
        paymentTxId: "tx_c1",
        createdAt: "2026-06-11T00:00:05.000Z",
      }),
    );
    const ledger = buildLedger(agents, delegations, capabilities, transactions);
    const report: MissionReport = {
      missionId: "m1",
      authorAgentId: "a_mgr",
      title: "T",
      summary: "S",
      sections: [{ heading: "H", body: "B", sourceCapabilityIds: ["c3"] }],
      createdAt: AT,
    };

    const md = artifactMarkdown(report, ledger, capabilities, agents, transactions);
    expect(md).toContain(
      "**x402 agent-to-agent** Research Agent — findings · Manager Agent paid Research Agent · 0.10 USDC · acquired",
    );
  });
});
