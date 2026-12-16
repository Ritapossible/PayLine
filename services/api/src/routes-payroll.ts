// Payroll routes: payees, bank accounts, run previews and the transactions the
// API prepares for people to sign in their own wallets. A signed-in person
// only (no API keys): every change here is signed by a human's Stellar key.
import type { FastifyInstance } from "fastify";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseUsdc } from "@payline/shared";
import type { Authenticator } from "./auth.js";
import { ApiError } from "./errors.js";
import type { BankAccount, PayeeView, PayrollRun, PayrollService, PreparedTx } from "./payroll.js";
import type { RateLimiter } from "./rate-limit.js";

export interface PayrollRoutesOptions {
  readonly auth: Authenticator;
  readonly payroll: PayrollService;
  readonly limiter: RateLimiter;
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
      refund_tx: l.refundTx,
      failure: l.failure,
    })),
    transactions: r.transactions.map((t) => transactionBody(t, networkPassphrase)),
    settlement: "Live Stellar Testnet settlement · sandbox bank payout",
    created_at: r.createdAt.toISOString(),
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

  app.get("/v1/payees", async (request) => ({ data: (await o.payroll.listPayees(await session(request.headers.authorization))).map(payeeBody) }));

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
      const t = await o.payroll.prepareInvite(await session(request.headers.authorization), { owner: b.owner, kind: b.kind, agent: b.agent ?? null });
      return reply.status(201).send(tx(t));
    },
  );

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
        const t = await o.payroll.prepareDestination(who, payeeId(request.params.id), mode, {
          nairaBps: b.naira_bps,
          usdcWallet: b.usdc_wallet,
          bankRef: b.bank_ref ?? null,
        });
        return reply.status(201).send(tx(t));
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
      o.limiter.hit("lookup", (await session(request.headers.authorization)).organizationId);
      const b = await o.payroll.registerBankAccount({ bankCode: request.body.bank_code, accountNumber: request.body.account_number });
      return reply.status(201).send(bankAccountBody(b));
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
      o.limiter.hit("payroll_preview", who.organizationId);
      const run = await o.payroll.preview(
        who,
        request.body.lines.map((l) => ({ payeeId: l.payee_id, grossUsdc: parseUsdc(l.gross_usdc) })),
      );
      return reply.status(201).send(runBody(run, passphrase));
    },
  );

  app.get("/v1/payroll-runs", async (request) => ({
    data: (await o.payroll.listRuns(await session(request.headers.authorization))).map((r) => runBody(r, passphrase)),
  }));

  app.get<{ Params: { id: string } }>("/v1/payroll-runs/:id", async (request) =>
    runBody(await o.payroll.getRun(await session(request.headers.authorization), request.params.id), passphrase),
  );

  app.get<{ Params: { id: string } }>("/v1/transactions/:id", async (request) =>
    tx(await o.payroll.getTransaction(await session(request.headers.authorization), request.params.id)),
  );

  // The signed envelope of a prepared transaction. It must be exactly what was prepared.
  app.post<{ Params: { id: string }; Body: { envelope: string } }>(
    "/v1/transactions/:id/submit",
    {
      // A 50-payee run_payroll envelope carries a large footprint.
      bodyLimit: 512 * 1024,
      schema: {
        body: { type: "object", required: ["envelope"], additionalProperties: false, properties: { envelope: { type: "string", minLength: 1, maxLength: 400_000 } } },
      },
    },
    async (request) => tx(await o.payroll.submitTransaction(await session(request.headers.authorization), request.params.id, request.body.envelope)),
  );
}
