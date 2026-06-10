import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, Chain, Transport, WalletClient } from "viem";
import {
  requestRootGrant,
  toRootGrantWire,
  type Erc7715PermissionResponse,
} from "./rootDelegation";
import { postRootDelegation, ORCHESTRATOR_URL } from "./orchestrator";
import type { Address, RootGrantWire } from "@authorityos/shared";

const MANAGER = "0xManager0000000000000000000000000000beef" as Address;
const USER_EOA = "0xUser000000000000000000000000000000000abc" as Address;
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as Address;
const CONTEXT = "0xabc123" as const;
const DELEGATION_MANAGER = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3" as const;

describe("toRootGrantWire", () => {
  it("maps an ERC-7715 permission response to the wire form", () => {
    const response: Erc7715PermissionResponse = {
      context: CONTEXT,
      signerMeta: { delegationManager: DELEGATION_MANAGER },
      dependencyInfo: [{ factory: "0xfac7", factoryData: "0xdeadbeef" }],
    };

    const wire = toRootGrantWire(response, MANAGER, USER_EOA);

    expect(wire).toEqual<RootGrantWire>({
      delegate: MANAGER,
      delegator: USER_EOA,
      permissionsContext: CONTEXT,
      delegationManager: DELEGATION_MANAGER,
      accountMetadata: [{ factory: "0xfac7", factoryData: "0xdeadbeef" }],
    });
  });

  it("throws when the grant carries no permission context", () => {
    expect(() =>
      toRootGrantWire(
        { signerMeta: { delegationManager: DELEGATION_MANAGER } },
        MANAGER,
        USER_EOA,
      ),
    ).toThrow(/no permission context/);
  });

  it("throws when the grant carries no delegationManager", () => {
    expect(() =>
      toRootGrantWire({ context: CONTEXT }, MANAGER, USER_EOA),
    ).toThrow(/no delegationManager/);
  });
});

describe("requestRootGrant", () => {
  /**
   * Fake a wallet client whose `.extend()` returns a provider exposing
   * `requestExecutionPermissions`. Captures the params it was called with.
   */
  type PermissionRequestParam = {
    chainId: number;
    signer: string;
    isAdjustmentAllowed: boolean;
    expiry: number;
    permission: {
      type: string;
      data: {
        tokenAddress: string;
        periodAmount: bigint;
        periodDuration: number;
        justification?: string;
      };
    };
  };

  function makeWalletClient(response: Erc7715PermissionResponse | undefined) {
    const requestExecutionPermissions = vi.fn(
      async (_params: PermissionRequestParam[]) =>
        response === undefined ? [] : [response],
    );
    const account = { address: USER_EOA } as unknown as Account;
    const walletClient = {
      account,
      extend: () => ({ requestExecutionPermissions }),
    } as unknown as WalletClient<Transport, Chain | undefined, Account>;
    return { walletClient, requestExecutionPermissions };
  }

  it("requests an erc20-token-periodic permission scoped to the Manager and maps the result", async () => {
    const { walletClient, requestExecutionPermissions } = makeWalletClient({
      context: CONTEXT,
      signerMeta: { delegationManager: DELEGATION_MANAGER },
    });

    const wire = await requestRootGrant({
      walletClient,
      managerAddress: MANAGER,
      chainId: 84532,
      tokenAddress: USDC,
      budgetCap: "50000000",
    });

    expect(wire).toEqual<RootGrantWire>({
      delegate: MANAGER,
      delegator: USER_EOA,
      permissionsContext: CONTEXT,
      delegationManager: DELEGATION_MANAGER,
      accountMetadata: undefined,
    });

    // The request grants USDC budget to the Manager on the right chain.
    const [params] = requestExecutionPermissions.mock.calls[0];
    expect(params).toHaveLength(1);
    const req = params[0];
    expect(req.chainId).toBe(84532);
    expect(req.signer).toBe(MANAGER);
    expect(req.isAdjustmentAllowed).toBe(true);
    expect(req.permission.type).toBe("erc20-token-periodic");
    expect(req.permission.data.tokenAddress).toBe(USDC);
    expect(req.permission.data.periodAmount).toBe(50000000n);
    expect(req.expiry).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it("throws when MetaMask returns no grant", async () => {
    const { walletClient } = makeWalletClient(undefined);
    await expect(
      requestRootGrant({
        walletClient,
        managerAddress: MANAGER,
        chainId: 84532,
        tokenAddress: USDC,
        budgetCap: "50000000",
      }),
    ).rejects.toThrow(/no grant/);
  });
});

describe("postRootDelegation", () => {
  afterEach(() => vi.restoreAllMocks());

  const wire: RootGrantWire = {
    delegate: MANAGER,
    delegator: USER_EOA,
    permissionsContext: CONTEXT,
    delegationManager: DELEGATION_MANAGER,
  };

  it("POSTs the root grant to the mission's root-delegation endpoint", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, delegationRef: "0xref" }), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRootDelegation("mission_42", wire);

    expect(res).toEqual({ ok: true, delegationRef: "0xref" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${ORCHESTRATOR_URL}/missions/mission_42/root-delegation`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual(wire);
  });

  it("throws the orchestrator's error on a non-2xx response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: "delegate does not match the minted Manager" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    await expect(postRootDelegation("m1", wire)).rejects.toThrow(
      /delegate does not match/,
    );
  });
});
