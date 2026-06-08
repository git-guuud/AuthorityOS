import type { Mission, MissionSnapshot } from "@authorityos/shared";

export const ORCHESTRATOR_URL =
  process.env.NEXT_PUBLIC_ORCHESTRATOR_URL ?? "http://localhost:4000";

export interface CreateMissionInput {
  goal: string;
  /** Budget in the smallest token unit (e.g. USDC 6dp). */
  budget: string;
  rootAccount: string;
}

export async function createMission(
  input: CreateMissionInput,
): Promise<Mission> {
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
