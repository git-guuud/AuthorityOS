/**
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ MOCK adapter helpers — no chain, no network.                               │
 * │ Shared utilities for the stub port adapters. Everything they produce is    │
 * │ flagged `mocked: true` so it can never be mistaken for a real on-chain tx. │
 * └──────────────────────────────────────────────────────────────────────────┘
 */

import { randomBytes } from "node:crypto";
import type { Address, TxKind } from "@authorityos/shared";
import type { TxReceipt } from "../../ports/index.js";

/** A random, well-formed (but meaningless) 20-byte address. */
export function randomAddress(): Address {
  return `0x${randomBytes(20).toString("hex")}` as Address;
}

/** A confirmed, clearly-mocked tx receipt for the given kind. */
export function mockTxReceipt(kind: TxKind): TxReceipt {
  return {
    kind,
    status: "confirmed",
    hash: null, // no real hash — real adapter fills this from 1Shot
    relayerRef: null,
    explorerUrl: null,
    mocked: true,
  };
}
