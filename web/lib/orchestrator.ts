import type {
  AuthorityEvent,
  Mission,
  MissionSnapshot,
  RootGrantWire,
} from "@authorityos/shared";

export const ORCHESTRATOR_URL =
  process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ?? "http://localhost:4000";

export interface CreateMissionInput {
  goal: string;
  /** Budget in the smallest token unit (e.g. USDC 6dp). */
  budget: string;
  rootAccount: string;
}

/** Launch-time config (`GET /config`): whether Option A signing is needed. */
export interface OrchestratorConfig {
  rootDelegationRequired: boolean;
  chainId: number;
  tokenAddress: string;
}

/** The terms `POST /missions` returns for the browser to sign (Option A). */
export interface RootDelegationTerms {
  required: boolean;
  chainId: number;
  tokenAddress: string;
  /** USDC budget cap (smallest units) to encode in the root → Manager grant. */
  budgetCap: string;
  /** The pre-minted Manager Smart Account the root delegates to. */
  managerAddress: string;
}

export interface CreateMissionResult {
  mission: Mission;
  rootDelegation: RootDelegationTerms;
}

/** Whether the orchestrator expects a browser-signed root delegation (Option A). */
export async function fetchOrchestratorConfig(): Promise<OrchestratorConfig> {
  const res = await fetch(`${ORCHESTRATOR_URL}/config`);
  if (!res.ok) throw new Error(`fetchOrchestratorConfig failed (${res.status})`);
  return res.json();
}

/** USDC has 6 decimals. */
const USDC_DECIMALS = 6;

/**
 * Convert a human USDC amount (e.g. "50", "1.5") to its smallest-unit string
 * (6dp), the form the orchestrator and on-chain layer use. Sub-unit precision is
 * rounded to the nearest unit. Returns "0" for blank/invalid input.
 */
export function usdcToSmallestUnit(usdc: string): string {
  const n = Number(usdc);
  if (!Number.isFinite(n) || n <= 0) return "0";
  return BigInt(Math.round(n * 10 ** USDC_DECIMALS)).toString();
}

export async function createMission(
  input: CreateMissionInput,
): Promise<CreateMissionResult> {
  const res = await fetch(`${ORCHESTRATOR_URL}/missions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `createMission failed (${res.status})`);
  }
  return res.json();
}

/**
 * Post the browser-granted ROOT → Manager permission (Option A, phase 2 — an
 * ERC-7715 permission context). The orchestrator ingests it (making that edge a
 * real grant) and starts the engine.
 */
export async function postRootDelegation(
  missionId: string,
  wire: RootGrantWire,
): Promise<{ ok: boolean; delegationRef: string }> {
  const res = await fetch(
    `${ORCHESTRATOR_URL}/missions/${missionId}/root-delegation`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(wire),
    },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `postRootDelegation failed (${res.status})`);
  }
  return res.json();
}

/**
 * Fire an agent mid-mission (`POST /missions/:id/agents/:agentId/fire`). The
 * orchestrator revokes the agent's inbound delegation immediately — the same
 * real off-chain teardown dissolution uses — so its next buy attempt fails
 * with `authority-revoked` while the rest of the institution keeps working.
 */
export async function fireAgent(
  missionId: string,
  agentId: string,
): Promise<void> {
  const res = await fetch(
    `${ORCHESTRATOR_URL}/missions/${missionId}/agents/${agentId}/fire`,
    { method: "POST" },
  );
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error ?? `fireAgent failed (${res.status})`);
  }
}

/**
 * Point-in-time snapshot of one mission's authority graph (`GET /missions/:id`).
 * The live graph seeds from this before folding the SSE stream, so a reload
 * mid-mission rebuilds rather than starting blank. Returns null on 404 (mission
 * not yet in the store) so the caller can fall back to the live stream alone.
 */
export async function fetchMissionSnapshot(
  missionId: string,
): Promise<MissionSnapshot | null> {
  const res = await fetch(`${ORCHESTRATOR_URL}/missions/${missionId}`);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`fetchMissionSnapshot failed (${res.status})`);
  }
  return res.json();
}

/**
 * Ordered authority-event log for a mission (`GET /missions/:id/events`). The
 * timeline seeds from this then folds the live SSE stream on top. Returns null
 * on 404 (mission not yet in the store) so the caller falls back to the live
 * stream alone.
 */
export async function fetchMissionEvents(
  missionId: string,
): Promise<AuthorityEvent[] | null> {
  const res = await fetch(`${ORCHESTRATOR_URL}/missions/${missionId}/events`);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`fetchMissionEvents failed (${res.status})`);
  }
  return res.json();
}
