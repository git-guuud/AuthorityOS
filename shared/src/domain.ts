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
  | "pending" // relayed via 1Shot, awaiting confirmation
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
  /** Tx that created this delegation on-chain (via 1Shot). */
  creationTxId: string | null;
  /** Tx that revoked it, once dissolved. */
  revocationTxId: string | null;
  createdAt: ISODateTime;
  updatedAt: ISODateTime;
}

// ─── Capability (acquired via x402) ──────────────────────────────────────────

export type CapabilityStatus = "purchasing" | "acquired" | "failed";

export interface Capability {
  id: string;
  missionId: string;
  /** Agent that purchased and holds this capability. */
  ownerAgentId: string;
  name: string; // e.g. "Premium Trend Data Feed"
  /** The x402-paywalled endpoint that was paid for. */
  endpoint: string;
  price: TokenAmount;
  status: CapabilityStatus;
  /** x402 payment tx, charged against the owner's delegated budget. */
  paymentTxId: string | null;
  createdAt: ISODateTime;
}

// ─── Transaction (relayed via 1Shot) ─────────────────────────────────────────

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
  /** 1Shot relayer's own id for correlating webhooks. */
  relayerRef: string | null;
  /** Block explorer URL once we have a hash. */
  explorerUrl: string | null;
  /** True if produced by a mock/stub rather than a real relayer call. */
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
  capabilities: Capability[];
  transactions: Transaction[];
}
