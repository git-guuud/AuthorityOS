import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPorts } from "./index.js";
import {
  MockReasoningAdapter,
  MockIdentityAdapter,
  MockDelegationAdapter,
  MockPaymentAdapter,
} from "./mock/index.js";
import { VeniceReasoningAdapter } from "./reasoning/index.js";
import {
  RealIdentityAdapter,
  RealDelegationAdapter,
  RealPaymentAdapter,
} from "./onchain/index.js";

/** createPorts() reads env to pick the reasoning brain — keep these isolated. */
describe("createPorts (reasoning provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.VENICE_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("uses Venice when REASONING_PROVIDER=venice (no key needed to construct)", () => {
    process.env.REASONING_PROVIDER = "venice";
    expect(createPorts().reasoning).toBeInstanceOf(VeniceReasoningAdapter);
  });

  it("defaults to Venice when VENICE_API_KEY is present", () => {
    process.env.VENICE_API_KEY = "vk";
    expect(createPorts().reasoning).toBeInstanceOf(VeniceReasoningAdapter);
  });

  it("forces the mock when REASONING_PROVIDER=mock (even with a key)", () => {
    process.env.REASONING_PROVIDER = "mock";
    process.env.VENICE_API_KEY = "vk";
    expect(createPorts().reasoning).toBeInstanceOf(MockReasoningAdapter);
  });

  it("defaults to the mock when no key and no provider are set", () => {
    expect(createPorts().reasoning).toBeInstanceOf(MockReasoningAdapter);
  });

  it("always leaves the on-chain ports defined (Days 3 & 5 still mock)", () => {
    process.env.REASONING_PROVIDER = "venice";
    const ports = createPorts();
    expect(ports.identity).toBeDefined();
    expect(ports.delegation).toBeDefined();
    expect(ports.payment).toBeDefined();
  });
});

/** Identity is independently selectable mock ↔ real (counterfactual Smart Accounts). */
describe("createPorts (identity provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.VENICE_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
    delete process.env.DELEGATION_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("uses real MetaMask Smart Account agents when IDENTITY_PROVIDER=real", () => {
    process.env.IDENTITY_PROVIDER = "real";
    expect(createPorts().identity).toBeInstanceOf(RealIdentityAdapter);
  });

  it("defaults to the mock identity when unset", () => {
    expect(createPorts().identity).toBeInstanceOf(MockIdentityAdapter);
  });

  it("identity selection is independent of the reasoning provider", () => {
    process.env.REASONING_PROVIDER = "venice";
    process.env.IDENTITY_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.reasoning).toBeInstanceOf(VeniceReasoningAdapter);
    expect(ports.identity).toBeInstanceOf(RealIdentityAdapter);
  });
});

/** Delegation is selectable mock ↔ real; real delegation implies real identity. */
describe("createPorts (delegation provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.VENICE_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
    delete process.env.DELEGATION_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("uses the real ERC-7710 + 1Shot delegation port when DELEGATION_PROVIDER=real", () => {
    process.env.DELEGATION_PROVIDER = "real";
    expect(createPorts().delegation).toBeInstanceOf(RealDelegationAdapter);
  });

  it("real delegation forces real identity (shared keystore — sign as the agent SAs)", () => {
    process.env.DELEGATION_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.identity).toBeInstanceOf(RealIdentityAdapter);
    expect(ports.delegation).toBeInstanceOf(RealDelegationAdapter);
  });

  it("real identity alone leaves delegation mock", () => {
    process.env.IDENTITY_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.identity).toBeInstanceOf(RealIdentityAdapter);
    expect(ports.delegation).toBeInstanceOf(MockDelegationAdapter);
  });

  it("defaults to the mock delegation when unset", () => {
    expect(createPorts().delegation).toBeInstanceOf(MockDelegationAdapter);
  });
});

/** Payment is selectable mock ↔ real; real payment implies real delegation+identity. */
describe("createPorts (payment provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.VENICE_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
    delete process.env.DELEGATION_PROVIDER;
    delete process.env.PAYMENT_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("uses the real x402 buyer when PAYMENT_PROVIDER=real", () => {
    process.env.PAYMENT_PROVIDER = "real";
    expect(createPorts().payment).toBeInstanceOf(RealPaymentAdapter);
  });

  it("real payment forces real delegation + identity (it redeems their delegations)", () => {
    process.env.PAYMENT_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.payment).toBeInstanceOf(RealPaymentAdapter);
    expect(ports.delegation).toBeInstanceOf(RealDelegationAdapter);
    expect(ports.identity).toBeInstanceOf(RealIdentityAdapter);
  });

  it("real delegation alone leaves payment mock", () => {
    process.env.DELEGATION_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.delegation).toBeInstanceOf(RealDelegationAdapter);
    expect(ports.payment).toBeInstanceOf(MockPaymentAdapter);
  });

  it("defaults to the mock payment when unset", () => {
    expect(createPorts().payment).toBeInstanceOf(MockPaymentAdapter);
  });
});
