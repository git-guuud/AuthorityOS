/**
 * Claude-backed adapters. Today this is the REAL ReasoningPort (Day 4 brain),
 * driven by the user's Anthropic credits. See reasoning.ts for the design.
 */

export {
  ClaudeReasoningAdapter,
  AnthropicLLM,
  ReasoningError,
  mapOrgPlan,
  mapAgentActions,
  type StructuredLLM,
  type CompleteArgs,
} from "./reasoning.js";
