/**
 * MOCK IdentityPort — mints a throwaway agent address instead of generating a
 * real agent key / Smart Account (Day 3 real adapter does that).
 *
 * Addresses are **deterministic**, not random: each adapter instance walks a
 * fixed seed + counter, so a fresh orchestrator process replays the exact same
 * authority graph every time — reproducibility for a rehearsed/recorded demo.
 * They still look like plausible 20-byte addresses (sha256-derived) and are
 * clearly mock-only (no real key backs them).
 */

import { createHash } from "node:crypto";
import type { Address } from "@authorityos/shared";
import type { AgentIdentity, IdentityPort } from "../../ports/index.js";

export class MockIdentityAdapter implements IdentityPort {
  private n = 0;

  constructor(private readonly seed = "authorityos-demo") {}

  async createAgentIdentity(): Promise<AgentIdentity> {
    const digest = createHash("sha256")
      .update(`${this.seed}:${this.n++}`)
      .digest("hex");
    return { address: `0x${digest.slice(0, 40)}` as Address };
  }
}
