// x402 for agents: an agent with no Payline account pays a Nigerian bank
// account over HTTP. The first call answers 402 with a firm quote (with the
// account holder's name masked) and x402 payment requirements for exactly the payout's
// total in USDC. The agent signs a USDC transfer and retries; we verify, check
// the limits, tell the anchor which wallet will pay, then the facilitator
// settles it on Stellar and the anchor takes it from there.
//
// payTo is the anchor's plain G address, not the payout's muxed one: the
// facilitator checks the transfer event's recipient against payTo, and the
// USDC contract reports the base account there (the muxed id goes in the event
// data), so a muxed payTo never verifies. The anchor matches the transfer by
// its sender instead, which is why the payout is armed with the payer first.
//
// Limits are plain code, checked from the database, never from a prompt.
import { createHmac } from "node:crypto";
import { MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import type { x402ResourceServer } from "@x402/core/server";
import type { PaymentPayload, PaymentRequired, PaymentRequirements, SettleResponse } from "@x402/core/types";
import { NGN_DECIMALS, formatUnits, newId } from "@payline/shared";
import { withTransaction, type Db } from "./db.js";
import { ApiError } from "./errors.js";
import { maskName } from "./bodies.js";
import type { Payout, PayoutService, Quote } from "./payouts.js";

export const X402_NETWORK = "stellar:testnet";
/** How long a signed payment authorisation may wait before it is settled. Fixed, because it is part of what the agent signs. */
const MAX_TIMEOUT_SECONDS = 120;
/** A payment must settle with at least this long left before the quote's deadline, or the deposit could arrive late. */
const DEADLINE_MARGIN_MS = 30_000;
const DAY_MS = 24 * 60 * 60_000;

export interface AgentLimits {
  /** Largest single payout, in kobo. */
  readonly perPaymentKobo: bigint;
  /** Most per rolling 24 hours, in kobo, for each paying wallet and each bank account. */
  readonly perDayKobo: bigint;
}

export interface X402Request {
  readonly amountKobo: bigint;
  readonly bankCode: string;
  readonly accountNumber: string;
  readonly reference: string;
  /** The agent's wallet: refunds go here, and it scopes the reference. */
  readonly refundTo: string;
}

export type X402Outcome =
  | { readonly kind: "payment_required"; readonly paymentRequired: PaymentRequired; readonly quote: Quote; readonly payout: Payout }
  | { readonly kind: "paid"; readonly payout: Payout; readonly settlement: SettleResponse | null }
  | { readonly kind: "in_progress"; readonly payout: Payout };

export interface X402ServiceOptions {
  readonly db: Db;
  readonly payouts: PayoutService;
  /** An initialised resource server with the Stellar exact scheme and a facilitator. */
  readonly server: x402ResourceServer;
  /** The USDC contract (SAC) on testnet: what the agent transfers. */
  readonly usdcContract: string;
  readonly limits: AgentLimits;
  /** Key for the bank-account hash used by the per-account limit. */
  readonly accountRefSecret: string;
  /** Public URL of the endpoint, shown in the 402. */
  readonly resourceUrl: string;
  /**
   * Resolves once the resource server knows the facilitator (its supported
   * kinds). Until then every call answers 503 x402_unavailable, so the API can
   * start and serve everything else while the facilitator is unreachable.
   */
  readonly ready?: () => Promise<void>;
  readonly now?: () => Date;
  /** Where facilitator failures are logged; their text is never sent to the caller. */
  readonly log?: (message: string) => void;
}

const naira = (kobo: bigint) => `₦${formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS)}`;

export class X402Service {
  readonly #o: X402ServiceOptions;
  readonly #now: () => Date;

  constructor(options: X402ServiceOptions) {
    if (Buffer.byteLength(options.accountRefSecret) < 32) throw new Error("account reference secret must be at least 32 bytes");
    this.#o = options;
    this.#now = options.now ?? (() => new Date());
  }

  accountRef(bankCode: string, accountNumber: string): Buffer {
    return createHmac("sha256", this.#o.accountRefSecret).update(`${bankCode}:${accountNumber}`).digest();
  }

  /** The organization that holds one agent wallet's payouts, created on first use. */
  async agentOrganization(address: string): Promise<string> {
    const found = await this.#o.db.query<{ organization_id: string }>("select organization_id from agents where address = $1", [address]);
    if (found.rows[0]) return found.rows[0].organization_id;
    return withTransaction(this.#o.db, async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`agent:${address}`]);
      const again = await client.query<{ organization_id: string }>("select organization_id from agents where address = $1", [address]);
      if (again.rows[0]) return again.rows[0].organization_id;
      const organizationId = newId("org");
      await client.query("insert into organizations (id, name) values ($1, $2)", [organizationId, `Agent ${address.slice(0, 6)}...${address.slice(-4)}`]);
      await client.query("insert into agents (address, organization_id) values ($1, $2)", [address, organizationId]);
      return organizationId;
    });
  }

  /**
   * One call of POST /v1/x402/payouts. Without a payment it prepares (or
   * finds) the payout and answers 402. With a payment it verifies, reserves
   * against the limits, settles once, and answers with the payout.
   */
  async handle(request: X402Request, paymentHeader: string | undefined): Promise<X402Outcome> {
    if (this.#o.ready) {
      try {
        await this.#o.ready();
      } catch {
        throw new ApiError("x402_unavailable", "x402 payments are unavailable just now: the payment facilitator cannot be reached; try again shortly");
      }
    }
    if (!StrKey.isValidEd25519PublicKey(request.refundTo)) throw new ApiError("invalid_request", "refund_to must be a G... Stellar address (your agent's wallet)");
    const { limits } = this.#o;
    if (request.amountKobo > limits.perPaymentKobo) {
      throw new ApiError("over_payment_limit", `agents can pay at most ${naira(limits.perPaymentKobo)} per payout on testnet`);
    }
    const organizationId = await this.agentOrganization(request.refundTo);
    const accountRef = this.accountRef(request.bankCode, request.accountNumber);

    let payout = await this.#o.payouts.findByReference(organizationId, request.reference);
    let quote: Quote;
    if (payout) {
      quote = await this.#o.payouts.getQuote(organizationId, payout.quoteId);
      if (quote.amountKobo !== request.amountKobo || quote.bank.code !== request.bankCode || !quote.accountRef?.equals(accountRef)) {
        throw new ApiError("reference_used", "this reference is already used for a different payout");
      }
      if (payout.x402?.state === "settled") return { kind: "paid", payout, settlement: null };
      if (payout.x402) return { kind: "in_progress", payout };
      if (payout.status !== "awaiting_funds" || payout.fundsDeadline.getTime() - this.#now().getTime() < DEADLINE_MARGIN_MS) {
        throw new ApiError("quote_expired", "this payout's quote has expired; use a new reference");
      }
    } else {
      // Checked before any quote exists, so a bank account over its limit costs nothing. The paying wallet is
      // checked once a payment names it: refund_to is chosen by the caller, so it is no identity to count against.
      await this.#checkDaily(request.amountKobo, { accountRef });
      quote = await this.#o.payouts.createQuote(organizationId, {
        amountKobo: request.amountKobo,
        bankCode: request.bankCode,
        accountNumber: request.accountNumber,
        accountRef,
      });
      ({ payout } = await this.#o.payouts.createPayout(
        { organizationId, agent: request.refundTo },
        { quoteId: quote.id, reference: request.reference, refundTo: request.refundTo },
      ));
    }

    const requirements = await this.requirementsFor(payout);
    if (paymentHeader === undefined) return this.#paymentRequired(requirements, quote, payout);

    let payload: PaymentPayload;
    try {
      payload = decodePaymentSignatureHeader(paymentHeader);
    } catch {
      return this.#paymentRequired(requirements, quote, payout, "the payment header could not be read");
    }
    const matched = this.#o.server.findMatchingRequirements(requirements, payload);
    if (!matched) return this.#paymentRequired(requirements, quote, payout, "the payment does not match this payout's requirements");

    const verified = await this.#o.server.verifyPayment(payload, matched);
    if (!verified.isValid || !verified.payer) {
      return this.#paymentRequired(requirements, quote, payout, `payment refused: ${verified.invalidReason ?? "invalid"}`);
    }
    const reserved = await this.#reserve(payout, verified.payer, accountRef, request);
    if (!reserved) return this.#again(payout);
    try {
      await this.#o.payouts.expectPayer(payout, verified.payer);
    } catch (error) {
      await this.#release(payout.id);
      throw error;
    }

    let settlement: SettleResponse;
    try {
      settlement = await this.#o.server.settlePayment(payload, matched);
    } catch (error) {
      // No answer: the transfer may or may not be on Stellar. Keep counting it, and let the anchor's watcher decide.
      await this.#o.db.query("update payouts set x402_state = 'unknown' where id = $1", [payout.id]);
      (this.#o.log ?? console.error)(`x402 payout ${payout.id}: settlement unconfirmed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ApiError("upstream_error", "the facilitator did not confirm the payment; poll the payout before paying again");
    }
    if (!settlement.success) {
      // Nothing moved, so the payout may be paid again, by this wallet or another. If the anchor cannot be
      // reached the payout stays armed for this wallet until its deadline, which only delays a retry.
      await this.#o.payouts.clearPayer(payout).catch(() => undefined);
      await this.#release(payout.id);
      return this.#paymentRequired(requirements, quote, payout, `settlement failed: ${settlement.errorReason ?? "unknown reason"}`);
    }
    await this.#o.db.query("update payouts set x402_state = 'settled', x402_tx = $2 where id = $1", [payout.id, settlement.transaction]);
    // The money has moved, so this cannot fail the request. Naming the transaction lets the anchor match it exactly
    // and frees the wallet for its next payout; without it the anchor still matches by sender.
    await this.#o.payouts.expectPayer(payout, verified.payer, settlement.transaction).catch(() => undefined);
    return { kind: "paid", payout: await this.#refreshed(payout), settlement };
  }

  /** The x402 requirements for a payout: exactly its total in USDC, to the anchor's plain G address (see the top of this file). */
  async requirementsFor(payout: Payout): Promise<PaymentRequirements[]> {
    return this.#o.server.buildPaymentRequirements({
      scheme: "exact",
      network: X402_NETWORK,
      payTo: MuxedAccount.fromAddress(payout.depositAddress, "0").baseAccount().accountId(),
      price: { asset: this.#o.usdcContract, amount: payout.totalUsdc.toString() },
      maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    });
  }

  async #paymentRequired(requirements: PaymentRequirements[], quote: Quote, payout: Payout, error?: string): Promise<X402Outcome> {
    const paymentRequired = await this.#o.server.createPaymentRequiredResponse(
      requirements,
      {
        url: this.#o.resourceUrl,
        description: `Pay ${naira(quote.amountKobo)} to ${maskName(quote.bank.accountName)} at ${quote.bank.name} (Live Stellar Testnet settlement · sandbox bank payout)`,
        mimeType: "application/json",
        serviceName: "Payline",
      },
      error,
    );
    return { kind: "payment_required", paymentRequired, quote, payout };
  }

  /**
   * Marks a verified payment as settling, after checking the daily limits for
   * the paying wallet, the refund wallet and the bank account. Locks are taken
   * in a fixed order so concurrent payments cannot both slip under a limit.
   */
  async #reserve(payout: Payout, payer: string, accountRef: Buffer, request: X402Request): Promise<boolean> {
    if (payout.fundsDeadline.getTime() - this.#now().getTime() < DEADLINE_MARGIN_MS) {
      throw new ApiError("quote_expired", "this payout's quote has expired; use a new reference");
    }
    return withTransaction(this.#o.db, async (client) => {
      const keys = [`x402:payer:${payer}`, `x402:account:${accountRef.toString("hex")}`].sort();
      for (const key of keys) await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
      await this.#checkDaily(request.amountKobo, { payer, accountRef }, client);
      // Armed: the worker follows it at the usual pace from now on.
      const marked = await client.query(
        "update payouts set x402_state = 'settling', x402_payer = $2, x402_at = now(), next_sync_at = now() where id = $1 and x402_state is null",
        [payout.id, payer],
      );
      return marked.rowCount === 1;
    });
  }

  /**
   * The 24-hour totals for the paying wallet (verified by the facilitator, so
   * it is the agent's real identity) and the bank account. The refund wallet
   * is not counted: any caller can name any wallet there, so counting it would
   * let one agent use up another's allowance.
   */
  async #checkDaily(amountKobo: bigint, who: { payer?: string; accountRef: Buffer }, q: Pick<Db, "query"> = this.#o.db): Promise<void> {
    const since = new Date(this.#now().getTime() - DAY_MS);
    const { rows } = await q.query<{ payer: string; account: string }>(
      `select
         coalesce(sum(p.amount_kobo) filter (where p.x402_payer = $2), 0)::text as payer,
         coalesce(sum(p.amount_kobo) filter (where q.account_ref = $3), 0)::text as account
       from payouts p join quotes q on q.id = p.quote_id
       where p.x402_state is not null and p.x402_at > $1`,
      [since, who.payer ?? null, who.accountRef],
    );
    const used = rows[0];
    const cap = this.#o.limits.perDayKobo;
    const over = (spent: string | undefined) => BigInt(spent ?? "0") + amountKobo > cap;
    if (over(used?.payer)) {
      throw new ApiError("over_daily_limit", `this wallet has reached the agent limit of ${naira(cap)} per 24 hours on testnet`);
    }
    if (over(used?.account)) throw new ApiError("over_daily_limit", `this bank account has reached the agent limit of ${naira(cap)} per 24 hours on testnet`);
  }

  /** Drops a reservation whose payment certainly did not move. */
  async #release(id: string): Promise<void> {
    await this.#o.db.query("update payouts set x402_state = null, x402_payer = null, x402_at = null where id = $1 and x402_state = 'settling'", [id]);
  }

  async #again(payout: Payout): Promise<X402Outcome> {
    const now = await this.#refreshed(payout);
    return now.x402?.state === "settled" ? { kind: "paid", payout: now, settlement: null } : { kind: "in_progress", payout: now };
  }

  async #refreshed(payout: Payout): Promise<Payout> {
    return (await this.#o.payouts.stored(payout.id)) ?? payout;
  }
}
