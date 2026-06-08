/**
 * MOCK IdentityPort — returns a throwaway random address instead of generating
 * a real agent key / Smart Account (Day 3 real adapter does that).
 */

import type { AgentIdentity, IdentityPort } from "../../ports/index.js";
import { randomAddress } from "./util.js";

export class MockIdentityAdapter implements IdentityPort {
  async createAgentIdentity(): Promise<AgentIdentity> {
    return { address: randomAddress() };
  }
}
