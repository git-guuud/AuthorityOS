import type { Mission } from "@authorityos/shared";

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
