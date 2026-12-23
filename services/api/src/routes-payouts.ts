import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseNgn } from "@payline/shared";
import { payoutBody, quoteBody } from "./bodies.js";
import type { Authenticator, Principal } from "./auth.js";
import type { Banks } from "./banks.js";
import { ChainUnavailable, payoutIdOf, type ReceiptReader } from "./chain-receipts.js";
import { ApiError } from "./errors.js";
import { PAYOUT_STATUSES, type Actor, type PayoutService, type PayoutStatus } from "./payouts.js";
import { claimQuery, privateReceiptProof, type PrivateProofOptions } from "./private-receipts.js";
import type { Db } from "./db.js";
import { idempotent } from "./idempotency.js";
import { receiptWithProof } from "./receipts.js";
import type { RateLimiter } from "./rate-limit.js";
import { TtlCache } from "./ttl-cache.js";

export interface PayoutRoutesOptions {
  readonly db: Db;
  readonly auth: Authenticator;
  readonly banks: Banks;
  readonly payouts: PayoutService;
  /** The receipts contract on testnet, linked from every payout. */
  readonly contractId: string;
  /** Reads receipts from the contract for the on-chain proof. */
  readonly receipts: ReceiptReader;
  readonly limiter: RateLimiter;
  /** Private-receipt proofs; the route answers private_proofs_unavailable until PROOF_SECRET and the circuit files are set. */
  readonly privateProofs?: Omit<PrivateProofOptions, "contractId">;
  /** How long a public receipt (with its on-chain check) is reused per payout id (default PUBLIC_RECEIPT_TTL_MS). */
  readonly publicReceiptTtlMs?: number;
  readonly now?: () => number;
}

/** A public receipt link can be opened by many people at once; each id is read at most this often. */
export const PUBLIC_RECEIPT_TTL_MS = 30_000;

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const rate = (units: bigint) => formatUnits(units, 7, 7);

const actorOf = (p: Principal): Actor => (p.kind === "key" ? { organizationId: p.organizationId, keyId: p.keyId } : { organizationId: p.organizationId, userId: p.userId });

const BANK_CODE = { type: "string", pattern: "^[0-9]{3,6}$" } as const;
const ACCOUNT_NUMBER = { type: "string", pattern: "^[0-9]{10}$" } as const;

// ---- CSV ----
const CSV_COLUMNS = [
  "payout_id", "created_at", "reference", "status", "amount_ngn", "pay_usdc", "fee_usdc", "total_usdc", "executed_rate",
  "reference_rate", "reference_date", "gap_bps", "bank_name", "bank_code", "account_number", "account_name", "deposit_tx",
  "receipt_tx", "refund_tx", "bank_reference", "network",
] as const;

/**
 * One CSV field: quoted when needed, and text is never read as a formula by a
 * spreadsheet. Numbers are written as they are: a negative gap must stay a number.
 */
export function csvField(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const DAY_MS = 86_400_000;

export function registerPayoutRoutes(app: FastifyInstance, o: PayoutRoutesOptions): void {
  const principal = (authorization: string | undefined) => o.auth.principal(authorization);

  app.get("/v1/banks", async () => ({ data: (await o.banks.list()).map((b) => ({ code: b.code, name: b.name })) }));

  app.post<{ Body: { bank_code: string; account_number: string } }>(
    "/v1/bank-accounts/resolve",
    {
      schema: {
        body: { type: "object", required: ["bank_code", "account_number"], additionalProperties: false, properties: { bank_code: BANK_CODE, account_number: ACCOUNT_NUMBER } },
      },
    },
    async (request) => {
      const who = await principal(request.headers.authorization);
      await o.limiter.hitIp("name_ip", request.ip);
      await o.limiter.hit("lookup", who.organizationId);
      const r = await o.banks.resolve(request.body.bank_code, request.body.account_number);
      return { bank_code: r.bankCode, bank_name: r.bankName, account_number: r.accountNumber, account_name: r.accountName };
    },
  );

  app.post<{ Body: { amount_ngn: string; bank_code: string; account_number: string } }>(
    "/v1/quotes",
    {
      schema: {
        body: {
          type: "object",
          required: ["amount_ngn", "bank_code", "account_number"],
          additionalProperties: false,
          properties: { amount_ngn: { type: "string", pattern: "^[0-9]{1,10}(\\.[0-9]{1,2})?$" }, bank_code: BANK_CODE, account_number: ACCOUNT_NUMBER },
        },
      },
    },
    async (request, reply) => {
      const who = await principal(request.headers.authorization);
      await o.limiter.hitIp("name_ip", request.ip);
      await o.limiter.hit("quote", who.organizationId);
      const b = request.body;
      return idempotent(o.db, request, reply, who.organizationId, async () => {
        const quote = await o.payouts.createQuote(who.organizationId, { amountKobo: parseNgn(b.amount_ngn), bankCode: b.bank_code, accountNumber: b.account_number });
        return { status: 201, body: quoteBody(quote) };
      });
    },
  );

  app.get<{ Params: { id: string } }>("/v1/quotes/:id", async (request) => {
    const who = await principal(request.headers.authorization);
    return quoteBody(await o.payouts.getQuote(who.organizationId, request.params.id));
  });

  app.post<{ Body: { quote_id: string; reference: string; funding_mode?: "deposit"; refund_to?: string } }>(
    "/v1/payouts",
    {
      schema: {
        body: {
          type: "object",
          required: ["quote_id", "reference"],
          additionalProperties: false,
          properties: {
            quote_id: { type: "string", maxLength: 64 },
            reference: { type: "string", maxLength: 64 },
            // Balance mode (a treasury signer limited on-chain) comes with the dashboard.
            funding_mode: { type: "string", enum: ["deposit"] },
            refund_to: { type: "string", maxLength: 56 },
          },
        },
      },
    },
    async (request, reply) => {
      const who = await principal(request.headers.authorization);
      const b = request.body;
      const { payout, created } = await o.payouts.createPayout(actorOf(who), {
        quoteId: b.quote_id,
        reference: b.reference,
        ...(b.refund_to === undefined ? {} : { refundTo: b.refund_to }),
      });
      return reply.status(created ? 201 : 200).send(payoutBody(payout, o.contractId));
    },
  );

  app.get<{ Params: { id: string } }>("/v1/payouts/:id", async (request) => {
    const who = await principal(request.headers.authorization);
    return payoutBody(await o.payouts.getPayout(who.organizationId, request.params.id), o.contractId);
  });

  // A public receipt for any payout, by its id (80 random bits), for the payee or anyone the payer
  // shares the link with: no key. The account name is masked and the payer's reference left out. Only once the receipt is written on-chain (a payout that never
  // settled has none, and answers 404 like an unknown id), so it is never a free name lookup.
  // Served from what the worker last read; limited per caller IP.
  // Reused for PUBLIC_RECEIPT_TTL_MS per id. Only answers with a receipt and a definite on-chain
  // check are kept: a 404 or an RPC outage is asked again next time.
  const publicReceipts = new TtlCache<unknown>({ ttlMs: o.publicReceiptTtlMs ?? PUBLIC_RECEIPT_TTL_MS, ...(o.now ? { now: o.now } : {}) });
  app.get<{ Params: { id: string } }>("/v1/public/receipts/:id", async (request) => {
    await o.limiter.hitIp("read", request.ip);
    const cached = publicReceipts.get(request.params.id);
    if (cached !== undefined) return cached;
    const payout = await o.payouts.stored(request.params.id);
    if (!payout?.receiptTx) throw new ApiError("not_found", "no receipt for this payout");
    const body = await receiptWithProof(payout, await o.payouts.getQuote(payout.organizationId, payout.quoteId), { reader: o.receipts, contractId: o.contractId, publicView: true });
    if (body.on_chain.state !== "unavailable") publicReceipts.set(request.params.id, body);
    return body;
  });

  // The receipt of one of the organization's payouts, with the same receipt read live from the contract.
  app.get<{ Params: { id: string } }>("/v1/receipts/:id", async (request) => {
    const who = await principal(request.headers.authorization);
    const payout = await o.payouts.getPayout(who.organizationId, request.params.id);
    return receiptWithProof(payout, await o.payouts.getQuote(who.organizationId, payout.quoteId), { reader: o.receipts, contractId: o.contractId });
  });

  // A zero-knowledge proof that this payout's paid receipt is in the contract's
  // private-receipt tree with values inside the bounds asked for. It names no
  // payout, payee or bank account, so the organization can hand it to the payee
  // to share; anyone checks it with the contract's verify_receipt_proof.
  app.get<{ Params: { id: string }; Querystring: unknown }>(
    "/v1/receipts/:id/private-proof",
    async (request) => {
      const who = await principal(request.headers.authorization);
      const query = claimQuery(request.query);
      const payout = await o.payouts.getPayout(who.organizationId, request.params.id);
      if (!o.privateProofs) throw new ApiError("private_proofs_unavailable", "private-receipt proofs are not set up on this server");
      await o.limiter.hit("private_proof", who.organizationId);
      const payoutId = payoutIdOf(payout.depositAddress);
      if (payoutId === null) throw new ApiError("receipt_not_committed", "this payout has no on-chain id");
      try {
        const receipt = await o.receipts.payoutReceipt(payoutId);
        if (receipt === null) throw new ApiError("receipt_not_paid", "no receipt has been written for this payout yet");
        return await privateReceiptProof(payoutId, receipt, query, { ...o.privateProofs, contractId: o.contractId });
      } catch (error) {
        if (error instanceof ChainUnavailable) throw new ApiError("chain_unavailable", "Stellar RPC could not be read just now; try again shortly");
        throw error;
      }
    },
  );

  app.get<{ Querystring: { status?: PayoutStatus; cursor?: string; limit?: number } }>(
    "/v1/payouts",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            status: { type: "string", enum: [...PAYOUT_STATUSES] },
            cursor: { type: "string", pattern: "^po_[0-9A-HJKMNP-TV-Z]{26}$" },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request) => {
      const who = await principal(request.headers.authorization);
      const q = request.query;
      const page = await o.payouts.listPayouts(who.organizationId, {
        limit: q.limit ?? 25,
        ...(q.status ? { status: q.status } : {}),
        ...(q.cursor ? { before: q.cursor } : {}),
      });
      return { data: page.data.map((p) => payoutBody(p, o.contractId)), next_cursor: page.nextCursor };
    },
  );

  // Totals over every payout, so a dashboard needn't page through them all to add them up.
  app.get("/v1/payouts/summary", async (request) => {
    const who = await principal(request.headers.authorization);
    const paid = await o.payouts.paidTotals(who.organizationId);
    return { paid: { count: paid.count, amount_ngn: ngn(paid.amountKobo) } };
  });

  app.get<{ Querystring: { from?: string; to?: string } }>(
    "/v1/payouts.csv",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } },
        },
      },
    },
    async (request, reply) => {
      const who = await principal(request.headers.authorization);
      // Whole UTC days; `to` is inclusive. Default: the last 31 days.
      const today = new Date(new Date().toISOString().slice(0, 10));
      const to = new Date((request.query.to ? new Date(request.query.to) : today).getTime() + DAY_MS);
      const from = request.query.from ? new Date(request.query.from) : new Date(to.getTime() - 31 * DAY_MS);
      if (from >= to) throw new ApiError("invalid_request", "from must be on or before to");
      if (to.getTime() - from.getTime() > 366 * DAY_MS) throw new ApiError("invalid_request", "export at most 366 days at a time");

      const rows = o.payouts.exportPayouts(who.organizationId, from, to);
      async function* csv(): AsyncGenerator<string> {
        yield `${CSV_COLUMNS.join(",")}\r\n`;
        for await (const { payout: p, quote: q } of rows) {
          const fields: (string | number | null)[] = [
            p.id, p.createdAt.toISOString(), p.reference, p.status, ngn(p.amountKobo), usdc(q.payUsdc), usdc(q.feeUsdc), usdc(p.totalUsdc),
            rate(q.executedRate), rate(q.referenceRate), q.referenceDate, q.gapBps, q.bank.name, q.bank.code, q.bank.accountMasked,
            q.bank.accountName, p.depositTx, p.receiptTx, p.refundTx, p.bankReference, "stellar:testnet",
          ];
          yield `${fields.map(csvField).join(",")}\r\n`;
        }
      }
      const name = `payline-payouts-${from.toISOString().slice(0, 10)}-to-${new Date(to.getTime() - DAY_MS).toISOString().slice(0, 10)}.csv`;
      return reply.type("text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).send(Readable.from(csv()));
    },
  );
}
