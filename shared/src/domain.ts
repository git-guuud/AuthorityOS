/**
 * AuthorityOS — canonical domain model.
 *
 * The authority graph IS the application state:
 *   - nodes  = the root Smart Account + temporary Agents
 *   - edges  = real ERC-7710 delegations (with scope + budget caveats)
 *
 * Every type here is shared verbatim between the orchestrator (authoritative)
 * and the web client (renders the live graph). Keep it free of runtime deps.
 */

export type Address = `0x${string}`;
export type TxHash = `0x${string}`;
export type ISODateTime = string;

/** A monetary amount, always in the smallest unit of PAYMENT_TOKEN (e.g. USDC 6dp). */
export type TokenAmount = string; // bigint-as-string to survive JSON without precision loss

// ─── Mission ────────────────────────────────────────────────────────────────

export type MissionStatus =
  | "draft"
  | "planning" // Manager Agent (Venice) is designing the org
  | "executing" // institution is doing the work
  | "dissolving" // revoking delegations, reclaiming budget
  | "completed"
  | "failed";

export interface Mission {
  id: string;
  goal: string;
  /** Total budget granted from the user's Smart Account for this mission. */
  budget: TokenAmount;
  status: MissionStatus;
  /** The root Smart Account that owns all authority for this mission. */
  rootAccount: Address;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ─── Agent (graph node) ──────────────────────────────────────────────────────

export type AgentKind =
  | "root" // the user's MetaMask Smart Account — source of all authority
  | "manager" // Venice-driven planner that designs the institution
  | "specialist"; // a temporary worker (Research, Writer, Trend Specialist, ...)

export type AgentStatus =
  | "spawning" // delegation tx in flight
  | "active"
  | "working"
  | "idle"
  | "revoking" // teardown tx in flight
  | "revoked"; // authority reclaimed; node will fade from the graph

export interface Budget {
  allocated: TokenAmount;
  spent: TokenAmount;
  /** allocated - spent, derived; carried explicitly for cheap rendering. */
  remaining: TokenAmount;
}

export interface Agent {
  id: string;
  missionId: string;
  kind: AgentKind;
  /** Human label shown in the graph, e.g. "Research Agent". */
  role: string;
  status: AgentStatus;
  /** On-chain identity this agent acts as (its own key / delegate account). */
  address: Address | null;
  /** Parent agent in the authority hierarchy; null only for the root. */
  parentId: string | null;
  budget: Budget;
  /** Capability ids this agent currently holds (acquired via x402). */
  capabilityIds: string[];
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ─── Delegation (graph edge) ─────────────────────────────────────────────────

export type DelegationStatus =
  | "pending" // submitted on-chain, awaiting confirmation
  | "active"
  | "revoking"
  | "revoked";

/** A scope constraint encoded as an ERC-7710 caveat. */
export interface Caveat {
  type: "budget-cap" | "allowed-target" | "expiry" | string;
  description: string;
  value: string;
}

export interface Delegation {
  id: string;
  missionId: string;
  /** Parent agent granting authority (delegator). */
  fromAgentId: string;
  /** Child agent receiving authority (delegate). */
  toAgentId: string;
  status: DelegationStatus;
  /** Budget ceiling encoded into this delegation. */
  budgetCap: TokenAmount;
  caveats: Caveat[];
  /**
   * On-chain reference for the signed ERC-7710 delegation (a hash of its
   * signature), set by the real DelegationPort. The orchestrator keys the
   * retained signed delegation by this, so `revoke()` can rebuild the exact
   * struct to disable. `null` for mock/unsigned (e.g. the browser-signed root
   * edge) delegations.
   */
  delegationRef: string | null;
  /** Tx that created this delegation (off-chain ERC-7710 signature). */
  creationTxId: string | null;
  /** Tx that revoked it, once dissolved. */
  revocationTxId: string | null;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

/**
 * A browser-granted ROOT → Manager permission, serialized for transport over
 * HTTP (browser → orchestrator). This is the result of an **ERC-7715 Advanced
 * Permissions** request (`wallet_requestExecutionPermissions`): MetaMask
 * auto-upgrades the user's EOA to an EIP-7702 smart account and returns an opaque,
 * already-encoded permission context (plus the DelegationManager that redeems it)
 * — exactly the shape the x402 facilitator's erc7710 scheme settles.
 *
 * Used by Option A: the root authority is the user's MetaMask account, and only
 * the browser can grant from it. The web app requests the permission, the user
 * approves in MetaMask, and we POST this context to the orchestrator, which
 * ingests it so the ROOT → Manager edge is a REAL grant (not a server-side mock).
 *
 * We deliberately do NOT round-trip a raw `Delegation` struct + signature: with
 * ERC-7715 the toolkit/MetaMask own the encoding, and the facilitator demands the
 * 7702 account model that a manually-built counterfactual Smart Account can't
 * satisfy. Every field is a string so it survives JSON intact.
 */
export interface RootGrantWire {
  /** Delegate — the Manager agent's Smart Account (the permission's `signer`). */
  delegate: Address;
  /**
   * Delegator — the user's EOA, which MetaMask auto-upgrades to an EIP-7702
   * smart account when granting. This is the account whose USDC ultimately moves.
   */
  delegator: Address;
  /**
   * The ERC-7715 encoded permission context (`PermissionResponse.context`) — the
   * opaque blob the facilitator redeems to move funds. No re-encoding on our side.
   */
  permissionsContext: string;
  /** DelegationManager the facilitator calls `redeemDelegations` on. */
  delegationManager: string;
  /**
   * Optional 7702 account dependency info (factory/factoryData) MetaMask returns,
   * for callers that must deploy/upgrade the account before redeeming.
   */
  accountMetadata?: Array<{ factory: string; factoryData: string }>;
}

// ─── Collaboration (a runtime peer-to-peer interdependency edge) ─────────────
//
// A `Delegation` is a HIERARCHY edge: authority flowing top-down (root → Manager
// → specialist). A `Collaboration` is the LATERAL counterpart — an agent, while
// working, decides it needs a PEER's help and requests it. The peer re-engages,
// produces the asked-for deliverable, and is PAID for it via a real inter-agent
// x402 settle (the requester's delegated budget → the peer). The edge is NOT in
// the Manager's original plan: it forms dynamically at runtime, so the org is a
// true graph of interdependencies, not just a delegation tree.

export type CollaborationStatus =
  | "requested" // the requester asked; the peer is (re-)engaging
  | "fulfilled" // the peer produced the deliverable and was paid (x402 settle)
  | "declined"; // not fulfilled — e.g. the requester's budget couldn't cover the fee

export interface Collaboration {
  id: string;
  missionId: string;
  /** The agent that asked for help (the requester / buyer of the peer's work). */
  fromAgentId: string;
  /** The peer that was asked (the seller of the requested work). */
  toAgentId: string;
  /** What the requester asked the peer to produce. */
  ask: string;
  status: CollaborationStatus;
  /**
   * The inter-agent x402 capability the requester bought from the peer to settle
   * this request (its `sellerAgentId` is the peer). Links the lateral edge to its
   * on-chain payment tx for provenance. Null until fulfilled (or if declined).
   */
  capabilityId: string | null;
  /** Why the request was declined; null unless status is "declined". */
  declineReason: string | null;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ─── Org graph (the reasoned institution design) ─────────────────────────────
//
// The PIVOT contract. Instead of returning a flat roster, the Manager (Venice)
// designs an arbitrary org *graph* for any goal: nodes are specialists, edges
// (`dependsOn`) are data dependencies, and the engine topologically executes
// whatever graph it returns (validated + bounded). This realizes design.md's
// thesis — Venice as "an operating system for organizational design."

/**
 * What an org node may buy via the x402-paywalled Venice gateway. The allowed
 * set is closed (the engine validator rejects anything else): a node can web-
 * search, reason, or generate an image — each a real on-chain x402 settle.
 */
export type OrgCapability = "web-search" | "reasoning" | "image";

/**
 * Bounded, data-driven growth: after this node consumes its dependencies and
 * buys, it may discover it needs help and spawn up to `maxChildren` sub-agents
 * via REAL ERC-7710 redelegation, each redelegated `perItemBudget`. The hard cap
 * (and `maxChildren × perItemBudget ≤ node.budget`) keeps a self-growing org from
 * exploding — enforced by the engine validator.
 */
export interface SpawnOnDiscovery {
  childRole: string;
  perItemBudget: TokenAmount;
  maxChildren: number;
}

/**
 * One node in a reasoned org graph. `id` is the stable handle edges reference;
 * `dependsOn` lists the ids whose OUTPUT this node consumes (the DAG edges, fed
 * to the node as context when it runs). A `gate` node does no work of its own —
 * it reviews its `dependsOn` outputs and may flag/fire them.
 */
export interface OrgNode {
  /** Stable ref used by edges. */
  id: string;
  /** Human label shown in the graph, e.g. "Lead Analyst". */
  role: string;
  objective: string;
  /** Budget cap redelegated to this node (base units of PAYMENT_TOKEN). */
  budget: TokenAmount;
  /** Ids whose OUTPUT this node consumes — the DAG edges. */
  dependsOn: string[];
  /** What this node may buy via x402. */
  capabilities: OrgCapability[];
  /** Optional bounded data-driven growth (see {@link SpawnOnDiscovery}). */
  spawnOnDiscovery?: SpawnOnDiscovery;
  /** When true, this node reviews its `dependsOn` outputs and may flag/fire. */
  gate?: boolean;
}

/**
 * The Manager's reasoned institution design for a mission — the whole pivot in
 * one type. Venice is free to design ANY graph within this schema (flat, deep, a
 * review loop, discover-then-fan-out); the engine validates it (acyclic, refs
 * exist, budgets ≤ cap, children bounded, capabilities in the allowed set) and
 * either executes it or falls back to a deterministic plan.
 */
export interface OrgGraph {
  /** The Manager's design rationale (surfaced in the UI). */
  summary: string;
  /** Budget cap the Manager holds (delegated from root); nodes sub-divide it. */
  managerBudget: TokenAmount;
  nodes: OrgNode[];
}

// ─── Capability (acquired via x402) ──────────────────────────────────────────

export type CapabilityStatus = "purchasing" | "acquired" | "failed";

/**
 * Why a capability purchase was refused. Both codes are delegation-level
 * rejections, not app preferences:
 *   - `budget-cap-exceeded` — the price exceeds the buyer's remaining delegated
 *     budget; the same ceiling is encoded on-chain in the delegation's
 *     erc20 transfer-amount caveat, so a settle would revert anyway. `caveat`
 *     carries the specific caveat that bounds the spend.
 *   - `authority-revoked` — the buyer's inbound delegation was revoked (fired
 *     mid-mission / dissolved); the signed grant was discarded, so it can never
 *     again be presented for x402 redemption.
 */
export interface CapabilityFailure {
  code: "budget-cap-exceeded" | "authority-revoked";
  /** Human-readable explanation rendered in the UI. */
  detail: string;
  /** The delegation whose caveat / revocation blocked the buy. */
  delegationId: string | null;
  /** The caveat that bounds the spend (budget-cap rejections). */
  caveat: Caveat | null;
}

export interface Capability {
  id: string;
  missionId: string;
  /** Agent that purchased and holds this capability. */
  ownerAgentId: string;
  name: string; // e.g. "CoinGecko market data"
  /** The x402-paywalled endpoint that was paid for. */
  endpoint: string;
  /**
   * Non-null marks an INTER-AGENT purchase: the seller is a peer agent in the
   * same mission (its work product, listed on the marketplace with a `payTo`
   * the seller controls), so the x402 settle moved USDC along an org edge —
   * the org chart acting as a payment network. Null for external capabilities.
   */
  sellerAgentId: string | null;
  price: TokenAmount;
  status: CapabilityStatus;
  /** Why the purchase was refused; null unless status is "failed". */
  failure: CapabilityFailure | null;
  /** x402 payment tx, charged against the owner's delegated budget. */
  paymentTxId: string | null;
  /**
   * For an `image` capability bought from the Venice gateway: the generated
   * image as a base64 `data:` URL, so the mission artifact renders as an
   * *illustrated* dossier (the cover + per-section visuals trace to this
   * purchase's settle tx). Omitted for non-image capabilities. The rest of the
   * purchased payload stays engine-internal (`capabilityData`); only this
   * renderable image rides in the snapshot/stream.
   */
  imageDataUrl?: string;
  createdAt: ISODateTime;
}

// ─── Mission report (the artifact the institution produces) ─────────────────

/**
 * One block of a {@link Deliverable} — the open-ended unit an agent composes its
 * artifact from. A block is either prose or a generated image, and the ordered
 * list of blocks IS the artifact's shape: a research report is a run of `text`
 * blocks; a comic is a run of `image` blocks (panels) each with a caption. No
 * artifact-specific schema — the goal decides the mix and order.
 *
 * Provenance rides on `cites` / `capabilityId`: a capability id resolves
 * (client-side) to the purchased capability and, through its `paymentTxId`, to
 * the on-chain x402 settle that bought the data or generated the image — so any
 * claim or panel is one click from BaseScan.
 */
export type DeliverableBlock =
  | {
      type: "text";
      /** Optional section/panel heading. */
      heading?: string;
      /** Prose paragraphs (plain text; blank-line separated). */
      body: string;
      /** Capabilities whose purchased data backs this block's claims. */
      cites?: string[];
    }
  | {
      type: "image";
      /** Caption / panel narration shown beneath the image. */
      caption?: string;
      /** The image capability whose `imageDataUrl` this block renders (provenance). */
      capabilityId: string;
      /** Any further capabilities the caption's facts are drawn from. */
      cites?: string[];
    };

/**
 * An open-ended work product an agent composes. Replaces the old fixed report:
 * the same type serves a research report, a comic, a campaign brief, etc. —
 * `kind` is a free-form, model-chosen label (display only) and `blocks` carry
 * the actual content in render order.
 */
export interface Deliverable {
  /** Free-form artifact label, e.g. "report" | "comic" | "campaign-brief". */
  kind: string;
  title: string;
  /** One-line summary / logline / abstract. */
  summary: string;
  blocks: DeliverableBlock[];
}

/**
 * The mission's final artifact: the {@link Deliverable} the Manager (Venice)
 * composes from the institution's purchased data + its specialists' deliverables.
 * Produced after purchases complete, before dissolution — it (and the receipts)
 * is what remains when the institution dissolves.
 */
export interface MissionReport extends Deliverable {
  missionId: string;
  /** Agent that composed the artifact (the Manager). */
  authorAgentId: string;
  createdAt: ISODateTime;
}

// ─── Transaction (on-chain authority action) ─────────────────────────────────

export type TxKind =
  | "account-upgrade"
  | "delegation"
  | "redelegation"
  | "revocation"
  | "x402-payment";

export type TxStatus = "queued" | "submitted" | "confirmed" | "failed";

export interface Transaction {
  id: string;
  missionId: string;
  kind: TxKind;
  status: TxStatus;
  hash: TxHash | null;
  /** Block explorer URL once we have a hash. */
  explorerUrl: string | null;
  /** True if produced by a mock/stub rather than a real on-chain action. */
  mocked: boolean;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ─── Snapshot (point-in-time authority graph) ────────────────────────────────

/**
 * A point-in-time projection of a mission's full authority graph, served by
 * `GET /missions/:id`. A client seeds its live graph from this and then folds
 * the SSE event stream on top — so a fresh client (or a page reload mid-mission)
 * rebuilds the graph instead of starting blank. Shared verbatim between the
 * orchestrator (which builds it from its store) and the web client.
 */
export interface MissionSnapshot {
  mission: Mission;
  agents: Agent[];
  delegations: Delegation[];
  /** Runtime peer-to-peer collaboration edges (lateral, not authority). */
  collaborations: Collaboration[];
  capabilities: Capability[];
  transactions: Transaction[];
  /** The synthesized research report, once the synthesis step completes. */
  report: MissionReport | null;
}
