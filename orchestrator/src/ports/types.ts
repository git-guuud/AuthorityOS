/**
 * AuthorityOS — port support types.
 *
 * These are the small, infrastructure-shaped contracts shared by every port.
 * Keeping them here (rather than in any one adapter) lets the engine stay
 * dependency-free and lets tests substitute deterministic fakes.
 */

import type {
  AuthorityEvent,
  ISODateTime,
  TxHash,
  TxKind,
  TxStatus,
} from "@authorityos/shared";

/**
 * The result of a single relayed on-chain action (delegate / redelegate /
 * revoke / x402 payment). Every port that touches the chain returns one of
 * these; the engine turns it into a persisted {@link Transaction} and emits a
 * `transaction.updated` event.
 *
 * `mocked` is load-bearing: the UI and STATUS.md surface it so a real on-chain
 * tx is never confused with a stubbed one. Mock adapters MUST set it `true`.
 */
export interface TxReceipt {
  kind: TxKind;
  status: TxStatus;
  hash: TxHash | null;
  /** 1Shot relayer id for correlating webhooks; null until a real relay. */
  relayerRef: string | null;
  explorerUrl: string | null;
  mocked: boolean;
}

/** Sink the engine publishes authority events to (satisfied by EventBus). */
export interface EventSink {
  publish(event: Omit<AuthorityEvent, "seq">): AuthorityEvent;
}

/**
 * Time + pacing, injected so the engine is deterministic under test. `sleep`
 * drives the demo's animation cadence in production and is a no-op in tests.
 */
export interface Clock {
  now(): ISODateTime;
  sleep(ms: number): Promise<void>;
}

/** Monotonic, prefixed id generator (e.g. `agent_…`), injectable for tests. */
export interface IdGenerator {
  next(prefix: string): string;
}
