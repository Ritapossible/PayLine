// Payroll routes: payees, bank accounts, run previews and the transactions the
// API prepares for people to sign in their own wallets. A signed-in person
// only (no API keys): every change here is signed by a human's Stellar key.
import type { FastifyInstance } from "fastify";
import { StrKey, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { needsFeeBump } from "@payline/stellar";
import { NGN_DECIMALS, USDC_DECIMALS, describeGap, formatUnits, parseUsdc } from "@payline/shared";
import type { Authenticator } from "./auth.js";
import { ApiError } from "./errors.js";
import { payslipId, type BankAccount, type PayeeView, type PayrollRun, type PayrollService, type Payslip, type PayslipProof, type PreparedTx } from "./payroll.js";
import type { Db } from "./db.js";
import { idempotent } from "./idempotency.js";
import type { RateLimiter } from "./rate-limit.js";

export interface PayrollRoutesOptions {
  readonly db: Db;
  readonly auth: Authenticator;
  readonly payroll: PayrollService;
  readonly limiter: RateLimiter;
  /** The payline_registry contract id, shown with each payslip's proof. */
  readonly contractId?: string;
}

const usdc = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);
const ngn = (kobo: bigint) => formatUnits(kobo, NGN_DECIMALS, NGN_DECIMALS);
const rate = (units: bigint) => formatUnits(units, 7, 7);
const txUrl = (hash: string) => `https://stellar.expert/explorer/testnet/tx/${hash}`;

const ADDRESS = { type: "string", pattern: "^[GC][A-Z2-7]{55}$" } as const;
/** Path ids are checked after sign-in, so a caller without a token always gets 401, never a hint. */
function payeeId(raw: string): number {
  const id = /^[1-9][0-9]{0,9}$/.test(raw) ? Number(raw) : 0;
  if (id < 1 || id > 4_294_967_295) throw new ApiError("not_found", "no such payee");
  return id;
}
const BANK_REF = { type: "string", pattern: "^[0-9a-f]{64}$" } as const;

export function bankAccountBody(b: BankAccount) {
  return { bank_ref: b.bankRef, bank_code: b.bankCode, bank_name: b.bankName, account_number: b.accountMasked, account_name: b.accountName };
}

export function transactionBody(t: PreparedTx, networkPassphrase: string) {
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    source: t.source,
    // A passkey wallet (C... source) signs only the authorization entries inside xdr; the relayer pays the fee.
    sign_with: StrKey.isValidContract(t.source) ? "auth_entries" : "transaction",
    fee_bump: !StrKey.isValidContract(t.source) && needsFeeBump(TransactionBuilder.fromXDR(t.xdr, networkPassphrase) as Transaction),
    hash: t.hash,
    xdr: t.xdr,
    network_passphrase: networkPassphrase,
    max_time: t.maxTime.toISOString(),
    ledger: t.ledger,
    url: t.status === "succeeded" ? txUrl(t.hash) : null,
    error: t.error,
    error_code: t.errorCode,
    payee_id: t.payeeId,
    payroll_run_id: t.payrollRunId,
    chunk: t.chunk,
    created_at: t.createdAt.toISOString(),
    updated_at: t.updatedAt.toISOString(),
  };
}

export function payeeBody(v: PayeeView) {
  const p = v.payee;
  return {
    id: p.id,
    employer: p.employer,
    owner: p.owner,
    kind: p.kind,
    agent: p.agent,
    status: !p.accepted ? "invited" : p.active ? "active" : "removed",
    destination: v.destination
      ? {
          naira_bps: v.destination.nairaBps,
          usdc_wallet: v.destination.usdcWallet,
          bank_ref: v.destination.bankRef,
          bank: v.bank ? bankAccountBody(v.bank) : null,
        }
      : null,
  };
}

export function runBody(r: PayrollRun, networkPassphrase: string) {
  return {
    id: r.id,
    run_id: r.runId.toString(),
    status: r.status,
    reference_rate: rate(r.referenceRate),
    reference_date: r.referenceDate,
    reference_source: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
    fee_bps: r.feeBps,
    totals: {
      gross_usdc: usdc(r.grossUsdc),
      fee_usdc: usdc(r.feeUsdc),
      total_usdc: usdc(r.totalUsdc),
      naira_leg_usdc: usdc(r.nairaUsdc),
      usdc_leg_usdc: usdc(r.usdcUsdc),
      amount_ngn: ngn(r.ngnOut),
    },
    legs: r.legs.map((l) => ({
      payee_id: l.payeeId,
      chunk: l.chunk,
      owner: l.owner,
      kind: l.kind,
      status: l.status,
      naira_bps: l.nairaBps,
      gross_usdc: usdc(l.grossUsdc),
      naira_leg_usdc: usdc(l.nairaLegUsdc),
      usdc_leg_usdc: usdc(l.usdcLeg),
      fee_usdc: usdc(l.feeUsdc),
      amount_ngn: ngn(l.ngnOut),
      executed_rate: l.executedRate === null ? null : rate(l.executedRate),
      gap_bps: l.gapBps,
      quote_id: l.quoteId,
      quote_expires_at: l.quoteExpiresAt?.toISOString() ?? null,
      usdc_wallet: l.usdcWallet,
      bank_ref: l.bankRef,
      bank: l.bank ? bankAccountBody(l.bank) : null,
      bank_reference: l.bankReference,
      bank_transfer_id: l.bankTransferId,
      refund_tx: l.refundTx,
      failure: l.failure,
    })),
    transactions: r.transactions.map((t) => transactionBody(t, networkPassphrase)),
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    created_at: r.createdAt.toISOString(),
  };
}

const dateOf = (yyyymmdd: number) => {
  const d = String(yyyymmdd);
  return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d;
};

export function payslipBody(p: Payslip) {
  const l = p.leg;
  return {
    id: payslipId(p.runId, l.payeeId),
    payroll_run_id: p.runId,
    run_id: p.chainRunId.toString(),
    payee_id: l.payeeId,
    owner: l.owner,
    kind: l.kind,
    status: l.status,
    gross_usdc: usdc(l.grossUsdc),
    usdc_leg_usdc: usdc(l.usdcLeg),
    usdc_wallet: l.usdcWallet,
    naira_bps: l.nairaBps,
    naira_leg_usdc: usdc(l.nairaLegUsdc),
    amount_ngn: ngn(l.ngnOut),
    executed_rate: l.executedRate === null ? null : rate(l.executedRate),
    reference_rate: rate(p.referenceRate),
    reference_date: p.referenceDate,
    reference_source: "https://www.cbn.gov.ng/api/GetAllExchangeRates",
    gap_bps: l.gapBps,
    gap: l.gapBps === null ? null : describeGap(l.gapBps),
    // Paid by the employer on top of the gross, never taken from the payee's pay or hidden in the rate.
    fee_usdc: usdc(l.feeUsdc),
    bank: l.bank ? bankAccountBody(l.bank) : null,
    bank_reference: l.bankReference,
    bank_transfer_id: l.bankTransferId,
    refund_tx: l.refundTx,
    failure: l.failure,
    transaction: { hash: p.tx.hash, ledger: p.tx.ledger, url: txUrl(p.tx.hash) },
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    created_at: p.createdAt.toISOString(),
  };
}

function proofBody(p: Payslip, proof: PayslipProof, contractId: string | null) {
  const c = proof.receipt;
  return {
    contract_id: contractId,
    call: `receipt(Payroll(${p.chainRunId.toString()}, ${p.leg.payeeId}))`,
    state: proof.state,
    receipt: c
      ? {
          gross_usdc: usdc(c.grossUsdc),
          usdc_leg_usdc: usdc(c.usdcLeg),
          naira_leg_usdc: usdc(c.nairaLegUsdc),
          amount_ngn: ngn(c.ngnOut),
          executed_rate: rate(c.executedRate),
          reference_rate: rate(c.referenceRate),
          reference_date: dateOf(c.referenceDate),
          gap_bps: c.gapBps,
          fee_usdc: usdc(c.feeUsdc),
          status: c.status,
          bank_reference: c.bankReference,
          refund_tx: c.refundTx,
          ledger: c.ledger,
        }
      : null,
    mismatches: proof.mismatches,
    ...(proof.message ? { message: proof.message } : {}),
  };
}

const DESTINATION_BODY = {
  type: "object",
  required: ["naira_bps", "usdc_wallet"],
  additionalProperties: false,
  properties: { naira_bps: { type: "integer", minimum: 0, maximum: 10_000 }, usdc_wallet: ADDRESS, bank_ref: BANK_REF },
} as const;

interface DestinationBody {
  naira_bps: number;
  usdc_wallet: string;
  bank_ref?: string;
}

export function registerPayrollRoutes(app: FastifyInstance, o: PayrollRoutesOptions): void {
  const session = (authorization: string | undefined) => o.auth.session(authorization);
  const passphrase = o.payroll.networkPassphrase;
  const tx = (t: PreparedTx) => transactionBody(t, passphrase);

  app.get("/v1/payees", async (request) => {
    const who = await session(request.headers.authorization);
    await o.limiter.hit("payees", who.organizationId);
    return { data: (await o.payroll.listPayees(who)).map(payeeBody) };
  });

  app.get<{ Params: { id: string } }>("/v1/payees/:id", async (request) => {
    const who = await session(request.headers.authorization);
    return payeeBody(await o.payroll.payee(who, payeeId(request.params.id)));
  });

  // An invite for the admin (the employer) to sign.
  app.post<{ Body: { owner: string; kind: "human" | "agent"; agent?: string } }>(
    "/v1/payees",
    {
      schema: {
        body: {
          type: "object",
          required: ["owner", "kind"],
          additionalProperties: false,
          properties: { owner: ADDRESS, kind: { type: "string", enum: ["human", "agent"] }, agent: ADDRESS },
        },
      },
    },
    async (request, reply) => {
      const b = request.body;
      const who = await session(request.headers.authorization);
      return idempotent(o.db, request, reply, who.organizationId, async () => ({
        status: 201,
        body: tx(await o.payroll.prepareInvite(who, { owner: b.owner, kind: b.kind, agent: b.agent ?? null })),
      }));
    },
  );

  // Taking a payee off the payroll, or inviting a removed payee back: for the business that pays them to sign.
  for (const [url, action] of [
    ["/v1/payees/:id/remove", "remove"],
    ["/v1/payees/:id/reinvite", "reinvite"],
  ] as const) {
    app.post<{ Params: { id: string } }>(url, async (request, reply) => {
      const who = await session(request.headers.authorization);
      await o.limiter.hit("prepare", who.userId);
      return idempotent(o.db, request, reply, who.organizationId, async () => ({
        status: 201,
        body: tx(await o.payroll.prepareMembership(who, payeeId(request.params.id), action)),
      }));
    });
  }

  // Accepting an invite or changing the destination: for the payee's owner to sign. Nobody else can.
  for (const [method, url, mode] of [
    ["POST", "/v1/payees/:id/accept", "accept"],
    ["PUT", "/v1/payees/:id/destination", "change"],
  ] as const) {
    app.route<{ Params: { id: string }; Body: DestinationBody }>({
      method,
      url,
      schema: { body: DESTINATION_BODY },
      handler: async (request, reply) => {
        const b = request.body;
        const who = await session(request.headers.authorization);
        await o.limiter.hit("prepare", who.userId);
        const prepare = async () => ({
          status: 201,
          body: tx(await o.payroll.prepareDestination(who, payeeId(request.params.id), mode, { nairaBps: b.naira_bps, usdcWallet: b.usdc_wallet, bankRef: b.bank_ref ?? null })),
        });
        if (method === "POST") return idempotent(o.db, request, reply, who.organizationId, prepare);
        const done = await prepare();
        return reply.status(done.status).send(done.body);
      },
    });
  }

  app.post<{ Body: { bank_code: string; account_number: string } }>(
    "/v1/bank-accounts",
    {
      schema: {
        body: {
          type: "object",
          required: ["bank_code", "account_number"],
          additionalProperties: false,
          properties: { bank_code: { type: "string", pattern: "^[0-9]{3,6}$" }, account_number: { type: "string", pattern: "^[0-9]{10}$" } },
        },
      },
    },
    async (request, reply) => {
      const who = await session(request.headers.authorization);
      await o.limiter.hitIp("name_ip", request.ip);
      await o.limiter.hit("lookup", who.organizationId);
      return idempotent(o.db, request, reply, who.organizationId, async () => ({
        status: 201,
        body: bankAccountBody(await o.payroll.registerBankAccount({ bankCode: request.body.bank_code, accountNumber: request.body.account_number })),
      }));
    },
  );

  app.post<{ Body: { lines: { payee_id: number; gross_usdc: string }[] } }>(
    "/v1/payroll-runs",
    {
      schema: {
        body: {
          type: "object",
          required: ["lines"],
          additionalProperties: false,
          properties: {
            lines: {
              type: "array",
              minItems: 1,
              maxItems: 500,
              items: {
                type: "object",
                required: ["payee_id", "gross_usdc"],
                additionalProperties: false,
                properties: {
                  payee_id: { type: "integer", minimum: 1, maximum: 4_294_967_295 },
                  gross_usdc: { type: "string", pattern: "^[0-9]{1,12}(\\.[0-9]{1,7})?$" },
                },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const who = await session(request.headers.authorization);
      return idempotent(o.db, request, reply, who.organizationId, async () => {
        // Counted only when the preview runs: a replayed answer asks nothing of the anchor.
        await o.limiter.hit("payroll_preview", who.organizationId);
        const run = await o.payroll.preview(
          who,
          request.body.lines.map((l) => ({ payeeId: l.payee_id, grossUsdc: parseUsdc(l.gross_usdc) })),
        );
        return { status: 201, body: runBody(run, passphrase) };
      });
    },
  );

  app.get("/v1/payroll-runs", async (request) => ({
    data: (await o.payroll.listRuns(await session(request.headers.authorization))).map((r) => runBody(r, passphrase)),
  }));

  app.get<{ Params: { id: string } }>("/v1/payroll-runs/:id", async (request) =>
    runBody(await o.payroll.getRun(await session(request.headers.authorization), request.params.id), passphrase),
  );

  app.get<{ Querystring: { payee_id?: number; cursor?: string; limit?: number } }>(
    "/v1/payslips",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          properties: {
            payee_id: { type: "integer", minimum: 1, maximum: 4_294_967_295 },
            cursor: { type: "string", maxLength: 64 },
            limit: { type: "integer", minimum: 1, maximum: 100 },
          },
        },
      },
    },
    async (request) => {
      const q = request.query;
      const page = await o.payroll.listPayslips(await session(request.headers.authorization), {
        ...(q.payee_id === undefined ? {} : { payeeId: q.payee_id }),
        ...(q.cursor === undefined ? {} : { cursor: q.cursor }),
        ...(q.limit === undefined ? {} : { limit: q.limit }),
      });
      return { data: page.data.map(payslipBody), next_cursor: page.nextCursor };
    },
  );

  app.get<{ Params: { id: string } }>("/v1/payslips/:id", async (request) => {
    const { payslip, proof } = await o.payroll.getPayslip(await session(request.headers.authorization), request.params.id);
    return { ...payslipBody(payslip), on_chain: proofBody(payslip, proof, o.contractId ?? null) };
  });

  app.get("/v1/treasury", async (request) => {
    const t = await o.payroll.treasury(await session(request.headers.authorization));
    return {
      account: t.account,
      usdc_balance: usdc(t.usdcBalance),
      usdc_ready: t.usdcReady,
      fee_bps: t.feeBps,
      url: `https://stellar.expert/explorer/testnet/account/${t.account}`,
    };
  });

  app.get<{ Params: { id: string } }>("/v1/transactions/:id", async (request) =>
    tx(await o.payroll.getTransaction(await session(request.headers.authorization), request.params.id)),
  );

  // The signed envelope of a prepared transaction (sign_with "transaction"), or its
  // authorization entries signed by a passkey wallet (sign_with "auth_entries").
  // Either must be exactly what was prepared, apart from the signatures.
  app.post<{ Params: { id: string }; Body: { envelope?: string; auth?: string[] } }>(
    "/v1/transactions/:id/submit",
    {
      // A 50-payee run_payroll envelope carries a large footprint.
      bodyLimit: 512 * 1024,
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          minProperties: 1,
          maxProperties: 1,
          properties: {
            envelope: { type: "string", minLength: 1, maxLength: 400_000 },
            auth: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", minLength: 1, maxLength: 20_000 } },
          },
        },
      },
    },
    async (request) => {
      const who = await session(request.headers.authorization);
      const { envelope, auth } = request.body;
      if (auth) {
        // The relayer sends this one and pays its fee.
        await o.limiter.hit("passkey_submit", who.userId);
        return tx(await o.payroll.submitAuthorization(who, request.params.id, auth));
      }
      if (!envelope) throw new ApiError("invalid_request", "send envelope or auth");
      return tx(await o.payroll.submitTransaction(who, request.params.id, envelope));
    },
  );
}
