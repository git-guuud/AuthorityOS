import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPorts } from "./index.js";
import { MockReasoningAdapter, MockIdentityAdapter } from "./mock/index.js";
import { ClaudeReasoningAdapter } from "./claude/index.js";
import { RealIdentityAdapter } from "./onchain/index.js";

/** createPorts() reads env to pick the reasoning brain — keep these isolated. */
describe("createPorts (reasoning provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("forces the mock when REASONING_PROVIDER=mock (even with a key)", () => {
    process.env.REASONING_PROVIDER = "mock";
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(createPorts().reasoning).toBeInstanceOf(MockReasoningAdapter);
  });

  it("uses Claude when REASONING_PROVIDER=claude", () => {
    process.env.REASONING_PROVIDER = "claude";
    expect(createPorts().reasoning).toBeInstanceOf(ClaudeReasoningAdapter);
  });

  it("defaults to Claude when a key is present and provider is unset", () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    expect(createPorts().reasoning).toBeInstanceOf(ClaudeReasoningAdapter);
  });

  it("defaults to the mock when no key and no provider are set", () => {
    expect(createPorts().reasoning).toBeInstanceOf(MockReasoningAdapter);
  });

  it("leaves delegation + payment mocked (Day 5 buyer / real DelegationPort pending)", () => {
    process.env.REASONING_PROVIDER = "claude";
    const ports = createPorts();
    expect(ports.delegation).toBeDefined();
    expect(ports.payment).toBeDefined();
  });
});

/** Identity is independently selectable mock ↔ real. */
describe("createPorts (identity provider selection)", () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.REASONING_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.IDENTITY_PROVIDER;
  });
  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("uses real secp256k1 agent keys when IDENTITY_PROVIDER=real", () => {
    process.env.IDENTITY_PROVIDER = "real";
    expect(createPorts().identity).toBeInstanceOf(RealIdentityAdapter);
  });

  it("defaults to the mock identity when unset", () => {
    expect(createPorts().identity).toBeInstanceOf(MockIdentityAdapter);
  });

  it("identity selection is independent of the reasoning provider", () => {
    process.env.REASONING_PROVIDER = "claude";
    process.env.IDENTITY_PROVIDER = "real";
    const ports = createPorts();
    expect(ports.reasoning).toBeInstanceOf(ClaudeReasoningAdapter);
    expect(ports.identity).toBeInstanceOf(RealIdentityAdapter);
  });
});
