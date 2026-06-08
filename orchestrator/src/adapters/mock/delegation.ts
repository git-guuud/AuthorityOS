/**
 * MOCK DelegationPort — fakes ERC-7710 delegate/redelegate/revoke without a
 * chain or 1Shot. Every receipt is `mocked: true`. The real adapter (Day 3)
 * signs ERC-7710 delegations and relays them through 1Shot.
 */

import { randomBytes } from "node:crypto";
import type {
  DelegateParams,
  DelegationPort,
  DelegationReceipt,
  RevokeParams,
  TxReceipt,
} from "../../ports/index.js";
import { mockTxReceipt } from "./util.js";

export class MockDelegationAdapter implements DelegationPort {
  async delegate(_params: DelegateParams): Promise<DelegationReceipt> {
    return {
      delegationRef: `0x${randomBytes(32).toString("hex")}`,
      tx: mockTxReceipt("delegation"),
    };
  }

  async redelegate(_params: DelegateParams): Promise<DelegationReceipt> {
    return {
      delegationRef: `0x${randomBytes(32).toString("hex")}`,
      tx: mockTxReceipt("redelegation"),
    };
  }

  async revoke(_params: RevokeParams): Promise<TxReceipt> {
    return mockTxReceipt("revocation");
  }
}
