/**
 * REAL PaymentPort — the x402 BUYER (Day 5, Option A — delegated payment).
 *
 * When an agent hits a capability gap it pays the seller's HTTP-402 paywall
 * (see services/capabilities). The payment is NOT drawn from the agent's own
 * balance: the agent pays by *redeeming an ERC-7710 delegation*, so the USDC
 * moves from the user's root MetaMask Smart Account, bounded on-chain by the
 * delegated budget cap. This is the AuthorityOS thesis — every spend is a real,
 * delegated, budget-capped one.
 *
 * Two collaborators, kept as seams so the transport is testable offline:
 *
 *   x402 handshake — REAL. We drive the sponsor x402 client stack:
 *     `@metamask/x402` `x402Erc7710Client` (the erc7710 buyer scheme) registered
 *     into `@x402/core` `x402Client` / `x402HTTPClient`. Flow: GET the endpoint →
 *     402 challenge (`PAYMENT-REQUIRED`) → build a signed payment payload (the
 *     scheme calls our delegationProvider for the redemption) → re-request with
 *     the `PAYMENT-SIGNATURE` header → 200 + a `PAYMENT-RESPONSE` carrying the
 *     facilitator-settled tx hash. `fetch` is injected so the round-trip is
 *     unit-testable against a fake seller with no network.
 *
 *   redemption (the `permissionContext`) — sourced from an injected
 *     {@link RedemptionProvider}. The real DelegationPort implements it (it holds
 *     the agents' parent-chained ERC-7710 delegations and encodes the full
 *     leaf→root permission context via the toolkit). This is the on-chain-coupled
 *     half: a *live* settlement additionally needs Base Sepolia USDC funded in the
 *     root Smart Account (myTasks.md). The transport here is complete and real;
 *     what it cannot prove offline is the facilitator actually moving funds.
 */

import type { Hex } from "viem";
import { x402Erc7710Client } from "@metamask/x402";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type {
  Network,
  PaymentRequirements,
  SchemeNetworkClient,
} from "@x402/core/types";
import type { Address, TokenAmount } from "@authorityos/shared";
import type {
  ListWorkProductParams,
  PaymentPort,
  PurchaseParams,
  PurchaseReceipt,
  WorkProductListing,
} from "../../ports/index.js";
import { defaultCapabilitiesBaseUrl } from "../reasoning/core.js";

type FetchLike = typeof fetch;

/** The ERC-7710 redemption a buyer presents to settle an x402 payment (Option A). */
export interface DelegationRedemption {
  /** DelegationManager the facilitator calls `redeemDelegations` on. */
  delegationManager: Hex;
  /** ABI-encoded delegation chain authorizing the spend (leaf→…→root). */
  permissionContext: Hex;
  /** Account whose USDC moves — the outermost delegator (the root Smart Account). */
  delegator: Hex;
}

/** What the PaymentPort tells the redemption source about a specific spend. */
export interface RedemptionContext {
  /** On-chain identity of the buying agent (its delegation is being redeemed). */
  buyerAddress: Address;
  /** Atomic token units the 402 challenge demands. */
  amount: bigint;
  /** ERC-20 asset (USDC) the challenge is priced in. */
  asset: Address;
  /** Seller address the payment settles to. */
  payTo: Address;
  /** CAIP-2 network the 402 challenge is on, e.g. "eip155:84532". */
  network: string;
  /**
   * The facilitator addresses the seller advertises in the 402 challenge
   * (`extra.facilitatorAddresses`). The redeemer of an ERC-7710 chain is the x402
   * facilitator, which is NOT the delegate — so a Manager→facilitator sub-hop must
   * constrain its redeemer to one of these (see the real DelegationPort's
   * `buildRedemption`). Absent on schemes that don't carry them.
   */
  facilitatorAddresses?: Address[];
}

/**
 * Source of ERC-7710 redemptions. The real DelegationPort implements this (it
 * holds the agents' signed delegations); the PaymentPort stays decoupled from
 * how a permission context is built so its x402 transport is testable in
 * isolation with a fake redemption.
 */
export interface RedemptionProvider {
  buildRedemption(ctx: RedemptionContext): Promise<DelegationRedemption>;
}

/** Does this object source ERC-7710 redemptions (the real DelegationPort does)? */
export function isRedemptionProvider(x: unknown): x is RedemptionProvider {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as RedemptionProvider).buildRedemption === "function"
  );
}

export interface RealPaymentConfig {
  /** CAIP-2 network id, e.g. "eip155:84532" (Base Sepolia). */
  network: string;
  /** Block-explorer tx base for a settled hash, e.g. "https://sepolia.basescan.org/tx/". */
  explorerTxBaseUrl?: string;
  /**
   * Base URL of the x402 marketplace (services/capabilities) where agents list
   * their work products for sale. Defaults to the running seller
   * ({@link defaultCapabilitiesBaseUrl}).
   */
  marketplaceBaseUrl?: string;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
}

export class RealPaymentAdapter implements PaymentPort {
  private readonly fetchImpl: FetchLike;
  private readonly marketplaceBaseUrl: string;

  constructor(
    private readonly redemptions: RedemptionProvider,
    private readonly config: RealPaymentConfig,
  ) {
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.marketplaceBaseUrl = (
      config.marketplaceBaseUrl ?? defaultCapabilitiesBaseUrl()
    ).replace(/\/+$/, "");
  }

  async purchaseCapability(params: PurchaseParams): Promise<PurchaseReceipt> {
    const { endpoint, buyerAddress, name, maxPrice } = params;

    // The erc7710 buyer scheme: when it builds a payload it calls our
    // delegationProvider for the redemption (Option A — redeem the buyer agent's
    // delegation so USDC moves from the root Smart Account).
    const erc7710 = new x402Erc7710Client({
      delegationProvider: (requirements) =>
        this.redemptions.buildRedemption({
          buyerAddress,
          amount: BigInt(requirements.amount),
          asset: requirements.asset as Address,
          payTo: requirements.payTo as Address,
          network: requirements.network,
          facilitatorAddresses: extractFacilitatorAddresses(requirements.extra),
        }),
    });
    const client = new x402Client().register(
      this.config.network as Network,
      erc7710 as unknown as SchemeNetworkClient,
    );
    const http = new x402HTTPClient(client);

    // 1. Unpaid request → the seller answers 402 with the payment requirements.
    const challengeRes = await this.fetchImpl(endpoint);
    if (challengeRes.status !== 402) {
      throw new Error(
        `x402 buyer: expected a 402 challenge from ${endpoint}, got HTTP ${challengeRes.status}`,
      );
    }
    const paymentRequired = http.getPaymentRequiredResponse((n) =>
      challengeRes.headers.get(n),
    );

    // 2. Build the signed payment payload (the scheme redeems the delegation via
    //    our provider), enforcing the agent's price ceiling before we commit. The
    //    engine also pre-flights the budget cap, but the port guards independently.
    const payload = await http.createPaymentPayload(paymentRequired);
    const accepted = payload.accepted as PaymentRequirements;
    const price = accepted.amount as TokenAmount;
    if (BigInt(price) > BigInt(maxPrice)) {
      throw new Error(
        `x402 buyer: "${name}" price ${price} exceeds the agent's ceiling ${maxPrice}`,
      );
    }

    // 3. Paid request → on success the seller serves the resource + a settle
    //    response header carrying the on-chain tx hash.
    const paidRes = await this.fetchImpl(endpoint, {
      headers: http.encodePaymentSignatureHeader(payload),
    });
    if (!paidRes.ok) {
      // In x402 v2 a rejected payment is a *re-issued 402 challenge*: the body is
      // an empty `{}` and the real reason (the facilitator's `invalidReason`) is
      // base64'd into the PAYMENT-REQUIRED header as `error`. Decode it so the
      // failure is diagnosable instead of an opaque "HTTP 402 — {}".
      const reason = decodeChallengeError(() => paidRes.headers.get("PAYMENT-REQUIRED"));
      const body = await paidRes.text().catch(() => "");
      const detail =
        reason ?? (body && body.trim() !== "{}" ? body.slice(0, 200) : undefined);
      throw new Error(
        `x402 buyer: paid request to ${endpoint} failed HTTP ${paidRes.status}` +
          (detail ? ` — ${detail}` : " — payment rejected (no reason given)"),
      );
    }
    const settle = http.getPaymentSettleResponse((n) => paidRes.headers.get(n));
    if (!settle.success) {
      throw new Error(
        `x402 buyer: facilitator did not settle "${name}": ${
          settle.errorReason ?? settle.errorMessage ?? "unknown reason"
        }`,
      );
    }

    const data = await paidRes.json().catch(() => null);
    const hash = settle.transaction as Hex;

    return {
      price,
      data,
      // A REAL on-chain x402 settlement (the facilitator redeemed the delegation).
      // Not a stub → `mocked: false`; the hash is the settlement tx.
      tx: {
        kind: "x402-payment",
        status: "confirmed",
        hash,
        explorerUrl: this.config.explorerTxBaseUrl
          ? `${this.config.explorerTxBaseUrl}${hash}`
          : null,
        mocked: false,
      },
    };
  }

  /**
   * List an agent's work product for sale on the marketplace
   * (services/capabilities `POST /agent-products`). The marketplace mounts a
   * real x402 paywall on the returned endpoint with `payTo` = the SELLING
   * agent's address, so a peer's purchase settles USDC to the seller on-chain.
   */
  async listWorkProduct(
    params: ListWorkProductParams,
  ): Promise<WorkProductListing> {
    const res = await this.fetchImpl(`${this.marketplaceBaseUrl}/agent-products`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: params.name,
        description: params.description,
        priceUsd: atomicUsdcToPriceUsd(params.price),
        payTo: params.sellerAddress,
        content: params.content,
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(
        `x402 marketplace: listing "${params.name}" failed HTTP ${res.status}` +
          (body ? ` — ${body.slice(0, 200)}` : ""),
      );
    }
    const { route } = (await res.json()) as { route?: string };
    if (typeof route !== "string" || !route.startsWith("/")) {
      throw new Error(
        `x402 marketplace: listing "${params.name}" returned no route`,
      );
    }
    return { endpoint: `${this.marketplaceBaseUrl}${route}`, price: params.price };
  }
}

/**
 * Atomic USDC (6dp bigint-string) → an x402 "$" price string, exactly
 * (no float math): 100000 → "$0.1", 250000 → "$0.25", 1000000 → "$1".
 */
export function atomicUsdcToPriceUsd(price: TokenAmount): string {
  const p = BigInt(price);
  const whole = p / 1_000_000n;
  const frac = (p % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `$${whole}.${frac}` : `$${whole}`;
}

/**
 * Decode the `error` (the facilitator's `invalidReason`) out of a re-issued 402
 * challenge. In x402 v2 a rejected payment comes back as a fresh challenge whose
 * body is `{}` and whose `{ x402Version, error, accepts }` object is base64'd into
 * the PAYMENT-REQUIRED header — so the only place the rejection reason lives is
 * that header. Returns undefined if the header is missing or unparseable.
 */
function decodeChallengeError(getHeader: () => string | null): string | undefined {
  const header = getHeader();
  if (!header) return undefined;
  try {
    const decoded = JSON.parse(
      Buffer.from(header, "base64").toString("utf8"),
    ) as { error?: unknown };
    return typeof decoded.error === "string" && decoded.error.length > 0
      ? decoded.error
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Pull the seller's advertised facilitator addresses out of a 402 challenge's
 * `extra`. The erc7710 challenge carries them as `extra.facilitatorAddresses`
 * (the addresses the facilitator settles from); the redemption source needs them
 * to scope the Manager→facilitator sub-hop's redeemer. Returns undefined when the
 * scheme doesn't advertise any (the redemption then falls back to its own logic).
 */
function extractFacilitatorAddresses(
  extra: Record<string, unknown> | undefined,
): Address[] | undefined {
  const raw = extra?.facilitatorAddresses;
  if (!Array.isArray(raw)) return undefined;
  const addresses = raw.filter((a): a is Address => typeof a === "string");
  return addresses.length > 0 ? addresses : undefined;
}
