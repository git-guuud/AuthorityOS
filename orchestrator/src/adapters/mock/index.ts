/**
 * The mock port bundle wired into the orchestrator today. Replace each adapter
 * with its real sponsor-backed counterpart on the day noted in TODO.md:
 *   reasoning  → Venice          (Day 4)
 *   identity   → agent keys       (Day 3)
 *   delegation → ERC-7710 + 1Shot (Day 3)
 *   payment    → x402             (Day 5)
 */

import type { Ports } from "../../ports/index.js";
import { MockReasoningAdapter } from "./reasoning.js";
import { MockIdentityAdapter } from "./identity.js";
import { MockDelegationAdapter } from "./delegation.js";
import { MockPaymentAdapter } from "./payment.js";

export { MockReasoningAdapter } from "./reasoning.js";
export { MockIdentityAdapter } from "./identity.js";
export { MockDelegationAdapter } from "./delegation.js";
export { MockPaymentAdapter } from "./payment.js";

export function createMockPorts(): Ports {
  return {
    reasoning: new MockReasoningAdapter(),
    identity: new MockIdentityAdapter(),
    delegation: new MockDelegationAdapter(),
    payment: new MockPaymentAdapter(),
  };
}
