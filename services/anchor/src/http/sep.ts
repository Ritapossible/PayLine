/**
 * SEP-6, SEP-12, SEP-24 and SEP-31 routes. They sit beside the SEP-10 and
 * SEP-38 routes in server.ts and use the same quote service and payout engine.
 *
 * Errors follow the SEPs: `{ "error": "..." }` with a 4xx status, plus the
 * special bodies SEP-6 and SEP-31 define when customer information is missing.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { MoneyError, NGN_DECIMALS, USDC_DECIMALS, formatUnits, parseNgn, parseUsdc } from "@payline/shared";
import { BankRailError } from "@payline/bank-rail";
import { MAX_PAYOUT_KOBO, MIN_PAYOUT_KOBO, PricingError, priceNairaPayout } from "../pricing.js";
import { QuoteError, type QuoteService } from "../quotes.js";
import { CustomerError, customerBody, isCustomerType, type CustomerService } from "../sep/customers.js";
import { SepError, sepStatus, transactionBody, type SepProtocol, type SepTransactions, type SepView } from "../sep/transactions.js";
import { FORM_CSP, confirmPage, formPage, messagePage, readyPage, statusPage } from "./form.js";
import { RateLimited } from "./limits.js";
import type { ReferenceRate } from "@payline/shared";

export interface SepRouteOptions {
  readonly customers: CustomerService;
  readonly transactions: SepTransactions;
  readonly quotes: QuoteService;
  readonly authed: (request: FastifyRequest) => Promise<string>;
  /** Rate limits and the daily cap, before anything that asks the bank for an account name (limits.ts). */
  readonly beforeBankCall?: (request: FastifyRequest, account: string) => Promise<void>;
  readonly referenceRate: () => Promise<ReferenceRate>;
  readonly usdcIssuer: string;
  readonly anchorAccount: string;
  readonly baseUrl: string;
  readonly spreadBps: number;
  readonly feeBps: number;
  readonly explorer?: string;
}

const EXPLORER = "https://stellar.expert/explorer/testnet";
const usdcAmount = (units: bigint) => formatUnits(units, USDC_DECIMALS, USDC_DECIMALS);

/** Limits in USDC, from the naira limits at today's rate, rounded outward. Indicative: quotes are exact. */
async function usdcLimits(o: SepRouteOptions): Promise<{ min: string; max: string }> {
  const reference = await o.referenceRate();
  const at = (kobo: bigint) => priceNairaPayout({ amountKobo: kobo, referenceRate: reference.rate, spreadBps: o.spreadBps, feeBps: o.feeBps }).totalUsdc;
  return { min: usdcAmount(at(MIN_PAYOUT_KOBO)), max: usdcAmount(at(MAX_PAYOUT_KOBO)) };
}

const SEP12_FIELDS = {
  first_name: { description: "First name" },
  last_name: { description: "Last name" },
  bank_number: { description: "Nigerian bank code, for example 058" },
  bank_account_number: { description: "10-digit NUBAN account number" },
};

class SepHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(String(body["error"] ?? "error"));
  }
}

const bad = (message: string) => new SepHttpError(400, { error: message });

/** Reads a field from a query string or a JSON, url-encoded or multipart body. */
function field(source: unknown, name: string): string | undefined {
  const value = (source as Record<string, unknown> | undefined)?.[name];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  return undefined;
}

export function registerSepRoutes(app: FastifyInstance, o: SepRouteOptions): void {
  const bankCall = (request: FastifyRequest, account: string) => o.beforeBankCall?.(request, account) ?? Promise.resolve();
  const usdcAsset = `stellar:USDC:${o.usdcIssuer}`;
  const ctx = () => ({ usdcAsset, anchorAccount: o.anchorAccount, baseUrl: o.baseUrl });
  const explorer = o.explorer ?? EXPLORER;

  /** SEP errors are handled here, before the server's own handler sees them. */
  async function guard<T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | FastifyReply> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof SepHttpError) return reply.status(error.status).send(error.body);
      if (error instanceof CustomerError) {
        return reply.status(error.code === "customer_not_found" ? 404 : error.code === "forbidden" ? 403 : 400).send({ error: error.message });
      }
      if (error instanceof SepError) {
        if (error.code === "transaction_not_found") return reply.status(404).send({ error: error.message });
        return reply.status(400).send({ error: error.message });
      }
      if (error instanceof QuoteError) return reply.status(error.code === "quote_not_found" ? 404 : 400).send({ error: error.message });
      if (error instanceof PricingError || error instanceof MoneyError) return reply.status(400).send({ error: error.message });
      throw error;
    }
  }

  function asset(code: string | undefined, issuer: string | undefined, sep38: string | undefined): void {
    if (sep38 !== undefined) {
      if (sep38 !== usdcAsset && sep38 !== "USDC") throw bad(`this anchor takes ${usdcAsset}`);
      return;
    }
    if (code !== "USDC") throw bad("asset_code must be USDC");
    if (issuer !== undefined && issuer !== o.usdcIssuer) throw bad(`asset_issuer must be ${o.usdcIssuer}`);
  }

  // ----------------------------------------------------------------- SEP-12

  app.get("/kyc/customer", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const q = request.query;
      const claimed = field(q, "account");
      if (claimed !== undefined && claimed !== account) throw new SepHttpError(403, { error: "account does not match the authenticated account" });
      const type = field(q, "type") ?? "sep31-receiver";
      if (!isCustomerType(type)) throw bad("type must be sep6-withdraw, sep31-sender or sep31-receiver");
      const id = field(q, "id");
      const customer = await o.customers.find(account, id !== undefined ? { id } : { type });
      return customerBody(customer?.type ?? type, customer);
    }),
  );

  app.put("/kyc/customer", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const b = request.body;
      const claimed = field(b, "account");
      if (claimed !== undefined && claimed !== account) throw new SepHttpError(403, { error: "account does not match the authenticated account" });
      const type = field(b, "type") ?? "sep31-receiver";
      if (!isCustomerType(type)) throw bad("type must be sep6-withdraw, sep31-sender or sep31-receiver");
      const id = field(b, "id");
      const values = {
        first_name: field(b, "first_name"),
        last_name: field(b, "last_name"),
        email_address: field(b, "email_address"),
        bank_number: field(b, "bank_number"),
        bank_account_number: field(b, "bank_account_number"),
      };
      const fields = Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined)) as Record<string, string>;
      if (fields["bank_number"] !== undefined || fields["bank_account_number"] !== undefined) await bankCall(request, account);
      const customer = await o.customers.put(account, { ...(id !== undefined ? { id } : {}), type, fields });
      return reply.status(202).send({ id: customer.id });
    }),
  );

  app.delete<{ Params: { account: string } }>("/kyc/customer/:account", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      if (request.params.account !== account) throw new SepHttpError(403, { error: "you can delete only your own customer data" });
      const { kept } = await o.customers.delete(account);
      return reply.status(200).send(kept ? { kept, note: "customers used by a transaction are kept for its record" } : {});
    }),
  );

  // ------------------------------------------------------------------ SEP-6

  app.get("/sep6/info", async () => {
    const limits = await usdcLimits(o);
    return {
      deposit: { USDC: { enabled: false } },
      "deposit-exchange": { USDC: { enabled: false } },
      withdraw: {
        USDC: {
          enabled: true,
          authentication_required: true,
          min_amount: Number(limits.min),
          max_amount: Number(limits.max),
          // Optional here: they can be set with SEP-12 PUT /customer instead.
          types: { bank_account: { fields: Object.fromEntries(Object.entries(SEP12_FIELDS).map(([k, v]) => [k, { ...v, optional: true }])) } },
        },
      },
      "withdraw-exchange": {
        USDC: {
          enabled: true,
          authentication_required: true,
          min_amount: Number(limits.min),
          max_amount: Number(limits.max),
          types: { bank_account: { fields: {} } },
        },
      },
      fee: { enabled: false, description: "The fee is part of each SEP-38 quote, as its own line" },
      transactions: { enabled: true, authentication_required: true },
      transaction: { enabled: true, authentication_required: true },
      features: { account_creation: false, claimable_balances: false },
    };
  });

  /** The SEP-6 withdraw response: where and how much to pay, and by when. */
  const withdrawResponse = async (view: SepView) => {
    if (view.tx.openMuxId !== null && view.tx.openDeadline !== null && !view.payout) {
      // Opened without an amount: any amount within the limits; the quote is fixed when it arrives.
      const limits = await usdcLimits(o);
      const memo = view.tx.openMuxId.toString();
      return {
        id: view.tx.id,
        account_id: o.anchorAccount,
        memo_type: "id",
        memo,
        eta: 600,
        min_amount: Number(limits.min),
        max_amount: Number(limits.max),
        extra_info: {
          message: `Send between ${limits.min} and ${limits.max} USDC to ${o.anchorAccount} with memo id ${memo} before ${view.tx.openDeadline.toISOString()}. The naira rate and fee are fixed when the USDC arrives and shown on the transaction; a payment outside the limits, a second payment or a late one is returned. For a rate fixed in advance, use /sep6/withdraw-exchange with a SEP-38 quote.`,
        },
      };
    }
    if (!view.payout || !view.quote) throw new Error("payout missing after withdraw");
    const memo = view.payout.muxId.toString();
    return {
      id: view.tx.id,
      account_id: o.anchorAccount,
      memo_type: "id",
      memo,
      eta: 600,
      min_amount: Number(usdcAmount(view.quote.totalUsdc)),
      max_amount: Number(usdcAmount(view.quote.totalUsdc)),
      fee_fixed: 0,
      fee_percent: 0,
      extra_info: {
        message: `Send exactly ${usdcAmount(view.quote.totalUsdc)} USDC to ${o.anchorAccount} with memo id ${memo} before ${view.payout.fundsDeadline.toISOString()}. Any other amount, or a late payment, is returned.`,
      },
    };
  };
  const customerErrors = (error: unknown): never => {
    if (error instanceof SepError && error.code === "customer_info_needed") {
      throw new SepHttpError(403, { type: "non_interactive_customer_info_needed", fields: Object.keys(SEP12_FIELDS) });
    }
    if (error instanceof SepError && error.code === "customer_not_accepted") {
      throw new SepHttpError(403, { type: "customer_info_status", status: "denied" });
    }
    throw error;
  };

  app.get("/sep6/withdraw", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const q = request.query;
      asset(field(q, "asset_code"), undefined, undefined);
      const type = field(q, "type");
      if (type !== undefined && type !== "bank_account") throw bad("type must be bank_account");
      const named = field(q, "account");
      if (named !== undefined && named !== account) throw bad("account must be the SEP-10 authenticated account");
      // SEP-6 lets the wallet send the customer's SEP-9 fields with the request (and the older dest /
      // dest_extra for the account number and bank code). They go through the same SEP-12 store and bank
      // check as PUT /customer, so a request carrying them is no shortcut past KYC.
      const sep9 = {
        first_name: field(q, "first_name"),
        last_name: field(q, "last_name"),
        email_address: field(q, "email_address"),
        bank_number: field(q, "bank_number") ?? field(q, "dest_extra"),
        bank_account_number: field(q, "bank_account_number") ?? field(q, "dest"),
      };
      const inline = Object.fromEntries(Object.entries(sep9).filter(([, v]) => v !== undefined)) as Record<string, string>;
      // With an amount the quote is fixed now and the payment must match it; without one it is fixed on arrival.
      const amount = field(q, "amount");
      // Both the bank fields and a firm quote ask the bank for the account name.
      if (amount !== undefined || inline["bank_number"] !== undefined || inline["bank_account_number"] !== undefined) await bankCall(request, account);
      if (Object.keys(inline).length > 0) await o.customers.put(account, { type: "sep6-withdraw", fields: inline });
      try {
        return await withdrawResponse(await o.transactions.withdraw(account, amount === undefined ? {} : { amountUsdc: parseUsdc(amount) }));
      } catch (error) {
        return customerErrors(error);
      }
    }),
  );

  app.get("/sep6/withdraw-exchange", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const q = request.query;
      asset(undefined, undefined, field(q, "source_asset"));
      if (field(q, "destination_asset") !== "iso4217:NGN") throw bad("destination_asset must be iso4217:NGN");
      const type = field(q, "type");
      if (type !== undefined && type !== "bank_account") throw bad("type must be bank_account");
      const quoteId = field(q, "quote_id");
      if (quoteId === undefined) throw bad("quote_id is required: get a firm quote from SEP-38 (context sep6) first");
      const amount = field(q, "amount");
      if (amount === undefined) throw bad("amount is required");
      await bankCall(request, account);
      try {
        return await withdrawResponse(await o.transactions.withdrawExchange(account, { quoteId, amountUsdc: parseUsdc(amount) }));
      } catch (error) {
        return customerErrors(error);
      }
    }),
  );

  const readOne = (protocol: SepProtocol) => (request: FastifyRequest, reply: FastifyReply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const id = field(request.query, "id");
      const stellarTransactionId = field(request.query, "stellar_transaction_id");
      const externalTransactionId = field(request.query, "external_transaction_id");
      if (id === undefined && stellarTransactionId === undefined && externalTransactionId === undefined) {
        throw bad("one of id, stellar_transaction_id or external_transaction_id is required");
      }
      const by = {
        ...(id === undefined ? {} : { id }),
        ...(stellarTransactionId === undefined ? {} : { stellarTransactionId }),
        ...(externalTransactionId === undefined ? {} : { externalTransactionId }),
      };
      return { transaction: transactionBody(await o.transactions.find(account, protocol, by), ctx()) };
    });

  const readMany = (protocol: SepProtocol) => (request: FastifyRequest, reply: FastifyReply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const q = request.query;
      asset(field(q, "asset_code"), undefined, undefined);
      const limitRaw = field(q, "limit");
      const olderRaw = field(q, "no_older_than");
      const limit = limitRaw === undefined ? undefined : Number(limitRaw);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw bad("limit must be a positive integer");
      const noOlderThan = olderRaw === undefined ? undefined : new Date(olderRaw);
      if (noOlderThan !== undefined && Number.isNaN(noOlderThan.getTime())) throw bad("no_older_than must be an ISO 8601 time");
      const kind = field(q, "kind");
      const views = await o.transactions.list(account, protocol, {
        ...(limit === undefined ? {} : { limit }),
        ...(noOlderThan === undefined ? {} : { noOlderThan }),
        ...(kind === undefined ? {} : { kinds: kind.split(",").map((k) => k.trim()) as never }),
      });
      return { transactions: views.map((v) => transactionBody(v, ctx())) };
    });

  app.get("/sep6/transaction", readOne("sep6"));
  app.get("/sep6/transactions", readMany("sep6"));

  // ----------------------------------------------------------------- SEP-24

  app.get("/sep24/info", async () => {
    const limits = await usdcLimits(o);
    return {
      deposit: { USDC: { enabled: false } },
      withdraw: { USDC: { enabled: true, min_amount: Number(limits.min), max_amount: Number(limits.max) } },
      fee: { enabled: false },
      features: { account_creation: false, claimable_balances: false },
    };
  });

  app.post("/sep24/transactions/deposit/interactive", (_request, reply) => reply.status(400).send({ error: "this anchor does not take deposits: it pays naira out" }));

  app.post("/sep24/transactions/withdraw/interactive", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const b = request.body;
      asset(field(b, "asset_code"), field(b, "asset_issuer"), undefined);
      const claimed = field(b, "account");
      if (claimed !== undefined && claimed !== account) throw new SepHttpError(403, { error: "account does not match the authenticated account" });
      const lang = field(b, "lang");
      const { tx, token } = await o.transactions.startInteractive(account, lang === undefined ? {} : { lang });
      return {
        type: "interactive_customer_info_needed",
        url: `${o.baseUrl}/sep24/form/${tx.id}?token=${encodeURIComponent(token)}`,
        id: tx.id,
      };
    }),
  );

  app.get("/sep24/transaction", readOne("sep24"));
  app.get("/sep24/transactions", readMany("sep24"));

  // The form: plain HTML for the wallet's webview or popup.
  const html = (reply: FastifyReply, status: number, body: string) =>
    reply.status(status).header("content-type", "text/html; charset=utf-8").header("content-security-policy", FORM_CSP).header("cache-control", "no-store").send(body);

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>("/sep24/form/:id", async (request, reply) => {
    const token = request.query.token ?? "";
    try {
      await o.transactions.formTransaction(request.params.id, token);
      return html(reply, 200, formPage({ action: `${o.baseUrl}/sep24/form/${request.params.id}`, token, banks: await o.quotes.banks() }));
    } catch (error) {
      if (error instanceof SepError) return html(reply, error.code === "transaction_not_found" ? 404 : 410, messagePage("This link can't be used", error.message));
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>("/sep24/form/:id", async (request, reply) => {
    const b = request.body;
    const token = field(b, "token") ?? "";
    const step = field(b, "step");
    const values = { bankCode: field(b, "bank_code") ?? "", accountNumber: (field(b, "account_number") ?? "").trim(), amount: (field(b, "amount") ?? "").replace(/,/g, "").trim() };
    const action = `${o.baseUrl}/sep24/form/${request.params.id}`;
    let formAccount: string;
    try {
      formAccount = (await o.transactions.formTransaction(request.params.id, token)).account;
    } catch (error) {
      if (error instanceof SepError) return html(reply, error.code === "transaction_not_found" ? 404 : 410, messagePage("This link can't be used", error.message));
      throw error;
    }
    const banks = await o.quotes.banks();
    const retry = (message: string) => html(reply, 400, formPage({ action, token, banks, values, error: message }));
    if (!/^[0-9]{3,6}$/.test(values.bankCode)) return retry("Choose a bank.");
    if (!/^[0-9]{10}$/.test(values.accountNumber)) return retry("The account number has 10 digits.");
    let amountKobo: bigint;
    try {
      amountKobo = parseNgn(values.amount);
    } catch {
      return retry("Enter the naira amount, for example 50000 or 50000.50.");
    }
    if (amountKobo < MIN_PAYOUT_KOBO || amountKobo > MAX_PAYOUT_KOBO) {
      return retry(`The amount must be between ₦${formatUnits(MIN_PAYOUT_KOBO, NGN_DECIMALS)} and ₦${formatUnits(MAX_PAYOUT_KOBO, NGN_DECIMALS)}.`);
    }
    try {
      // Both steps ask the bank for the account name; the form counts against its wallet's limits.
      await bankCall(request, formAccount);
    } catch (error) {
      if (error instanceof RateLimited) return html(reply, 429, formPage({ action, token, banks, values, error: "Too many account checks. Wait a minute, then try again." }));
      throw error;
    }
    try {
      if (step === "confirm") {
        const view = await o.transactions.completeInteractive(request.params.id, token, { bankCode: values.bankCode, accountNumber: values.accountNumber, amountKobo });
        if (!view.quote || !view.payout) throw new Error("payout missing after the form");
        return html(reply, 200, readyPage({ quote: view.quote, anchorAccount: o.anchorAccount, memo: view.payout.muxId.toString(), deadline: view.payout.fundsDeadline }));
      }
      const named = await o.quotes.nameCheck(values.bankCode, values.accountNumber);
      const reference = await o.referenceRate();
      const price = priceNairaPayout({ amountKobo, referenceRate: reference.rate, spreadBps: o.spreadBps, feeBps: o.feeBps });
      return html(
        reply,
        200,
        confirmPage({
          action,
          token,
          bankCode: values.bankCode,
          bankName: named.bankName,
          accountNumber: values.accountNumber,
          accountName: named.accountName,
          amount: formatUnits(amountKobo, NGN_DECIMALS, NGN_DECIMALS),
          indicativeUsdc: usdcAmount(price.totalUsdc),
        }),
      );
    } catch (error) {
      if (error instanceof QuoteError || error instanceof PricingError) return retry(error.message);
      if (error instanceof BankRailError && (error.code === "invalid_request" || error.code === "rejected")) return retry("The bank could not find this account. Check the bank and the number.");
      if (error instanceof SepError) return html(reply, 410, messagePage("This link can't be used", error.message));
      throw error;
    }
  });

  // more_info_url for every protocol: status and amounts, account number masked.
  app.get<{ Params: { id: string } }>("/transactions/:id", async (request, reply) => {
    const view: SepView | null = await o.transactions.publicView(request.params.id);
    if (!view) return html(reply, 404, messagePage("Not found", "There is no transaction with this id."));
    return html(
      reply,
      200,
      statusPage({ id: view.tx.id, status: sepStatus(view.tx.protocol, view), quote: view.quote, receiptTx: view.payout?.recordTx ?? null, explorer }),
    );
  });

  // ----------------------------------------------------------------- SEP-31

  app.get("/sep31/info", async () => {
    const limits = await usdcLimits(o);
    return {
      receive: {
        USDC: {
          enabled: true,
          quotes_supported: true,
          quotes_required: true,
          min_amount: Number(limits.min),
          max_amount: Number(limits.max),
          funding_methods: ["WIRE"],
          sep12: {
            sender: { types: { "sep31-sender": { description: "The person or business sending the money: first and last name" } } },
            receiver: { types: { "sep31-receiver": { description: "The person receiving naira: name and Nigerian bank account" } } },
          },
        },
      },
    };
  });

  app.post("/sep31/transactions", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      const b = request.body;
      asset(field(b, "asset_code"), field(b, "asset_issuer"), undefined);
      const destination = field(b, "destination_asset");
      if (destination !== undefined && destination !== "iso4217:NGN") throw bad("destination_asset must be iso4217:NGN");
      const amount = field(b, "amount");
      const quoteId = field(b, "quote_id");
      const senderId = field(b, "sender_id");
      const receiverId = field(b, "receiver_id");
      if (amount === undefined) throw bad("amount is required");
      if (quoteId === undefined) throw bad("quote_id is required: quotes_required is true (SEP-38, context sep31)");
      if (senderId === undefined || receiverId === undefined) throw new SepHttpError(400, { error: "customer_info_needed", type: senderId === undefined ? "sep31-sender" : "sep31-receiver" });
      await bankCall(request, account);
      try {
        const view = await o.transactions.receive(account, { quoteId, amountUsdc: parseUsdc(amount), senderId, receiverId });
        return reply.status(201).send({
          id: view.tx.id,
          stellar_account_id: o.anchorAccount,
          stellar_memo_type: "id",
          stellar_memo: view.payout?.muxId.toString(),
        });
      } catch (error) {
        if (error instanceof SepError && (error.code === "customer_info_needed" || error.code === "customer_not_accepted")) {
          throw new SepHttpError(400, { error: "customer_info_needed", type: error.customerType ?? "sep31-receiver" });
        }
        throw error;
      }
    }),
  );

  app.get<{ Params: { id: string } }>("/sep31/transactions/:id", (request, reply) =>
    guard(reply, async () => {
      const account = await o.authed(request);
      return { transaction: transactionBody(await o.transactions.get(account, "sep31", request.params.id), ctx()) };
    }),
  );
}
