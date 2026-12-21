/**
 * SEP-12 customers: who receives the naira, and their bank account.
 *
 * A customer belongs to the SEP-10 account that created it, one per type.
 * Bank details are checked with the bank (a name check) before the customer is
 * ACCEPTED, the same check every Payline payout makes. This is a testnet
 * anchor: it does not verify identity documents, and the status says so.
 */
import { BankRailError, type BankRail } from "@payline/bank-rail";
import { maskAccount, newId } from "@payline/shared";
import type { Db } from "../db/index.js";

export const CUSTOMER_TYPES = ["sep6-withdraw", "sep31-sender", "sep31-receiver"] as const;
export type CustomerType = (typeof CUSTOMER_TYPES)[number];
export const isCustomerType = (v: unknown): v is CustomerType => typeof v === "string" && (CUSTOMER_TYPES as readonly string[]).includes(v);

export type CustomerStatus = "NEEDS_INFO" | "ACCEPTED" | "REJECTED";

/** SEP-9 field names this anchor collects. */
type FieldName = "first_name" | "last_name" | "email_address" | "bank_number" | "bank_account_number";

interface FieldSpec {
  readonly description: string;
  readonly pattern: RegExp;
  readonly optional?: boolean;
}

const FIELDS: Record<FieldName, FieldSpec> = {
  first_name: { description: "First name", pattern: /^[\p{L}][\p{L} '.-]{0,63}$/u },
  last_name: { description: "Last name", pattern: /^[\p{L}][\p{L} '.-]{0,63}$/u },
  email_address: { description: "Email address", pattern: /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/, optional: true },
  bank_number: { description: "Nigerian bank code (CBN or NIP code, for example 058)", pattern: /^[0-9]{3,6}$/ },
  bank_account_number: { description: "10-digit NUBAN account number", pattern: /^[0-9]{10}$/ },
};

/** What each customer type must provide. A sender is named; a receiver also names the bank account. */
const REQUIRED: Record<CustomerType, readonly FieldName[]> = {
  "sep6-withdraw": ["first_name", "last_name", "bank_number", "bank_account_number"],
  "sep31-sender": ["first_name", "last_name"],
  "sep31-receiver": ["first_name", "last_name", "bank_number", "bank_account_number"],
};

const optionalFor = (_type: CustomerType): readonly FieldName[] => ["email_address"];

export class CustomerError extends Error {
  override readonly name = "CustomerError";
  constructor(
    readonly code: "invalid_field" | "customer_not_found" | "forbidden",
    message: string,
  ) {
    super(message);
  }
}

export interface CustomerRow {
  readonly id: string;
  readonly account: string;
  readonly type: CustomerType;
  readonly firstName: string | null;
  readonly lastName: string | null;
  readonly emailAddress: string | null;
  readonly bankNumber: string | null;
  readonly bankAccountNumber: string | null;
  readonly bankName: string | null;
  readonly bankAccountName: string | null;
  readonly status: CustomerStatus;
  readonly message: string | null;
}

type Row = Record<string, unknown>;
const opt = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toCustomer(r: Row): CustomerRow {
  return {
    id: String(r["id"]),
    account: String(r["account"]),
    type: r["type"] as CustomerType,
    firstName: opt(r["first_name"]),
    lastName: opt(r["last_name"]),
    emailAddress: opt(r["email_address"]),
    bankNumber: opt(r["bank_number"]),
    bankAccountNumber: opt(r["bank_account_number"]),
    bankName: opt(r["bank_name"]),
    bankAccountName: opt(r["bank_account_name"]),
    status: r["status"] as CustomerStatus,
    message: opt(r["message"]),
  };
}

const COLUMN: Record<FieldName, keyof CustomerRow> = {
  first_name: "firstName",
  last_name: "lastName",
  email_address: "emailAddress",
  bank_number: "bankNumber",
  bank_account_number: "bankAccountNumber",
};

export interface CustomerServiceOptions {
  readonly db: Db;
  readonly rail: BankRail;
  /** Looks a bank code up on the provider's list (cached by the quote service). */
  readonly bankName: (code: string) => Promise<string>;
}

export class CustomerService {
  readonly #o: CustomerServiceOptions;

  constructor(options: CustomerServiceOptions) {
    this.#o = options;
  }

  async find(account: string, by: { id?: string; type?: CustomerType }): Promise<CustomerRow | null> {
    if (by.id !== undefined) {
      const { rows } = await this.#o.db.query("select * from sep12_customers where id = $1", [by.id]);
      const found = rows[0] ? toCustomer(rows[0] as Row) : null;
      // Someone else's customer reads as missing, never as someone else's.
      if (!found || found.account !== account) throw new CustomerError("customer_not_found", "customer not found");
      return found;
    }
    const { rows } = await this.#o.db.query("select * from sep12_customers where account = $1 and type = $2", [account, by.type ?? "sep31-receiver"]);
    return rows[0] ? toCustomer(rows[0] as Row) : null;
  }

  /**
   * Creates or updates the caller's customer of this type. Fields not sent
   * keep their value. The status is worked out again from the result, and
   * the bank account is checked with the bank whenever it changes.
   */
  async put(account: string, input: { id?: string; type: CustomerType; fields: Partial<Record<FieldName, string>> }): Promise<CustomerRow> {
    const fields: Partial<Record<FieldName, string>> = {};
    for (const [name, raw] of Object.entries(input.fields) as [FieldName, string | undefined][]) {
      if (raw === undefined) continue;
      const value = raw.trim();
      if (!FIELDS[name].pattern.test(value)) throw new CustomerError("invalid_field", `${name} is not valid: ${FIELDS[name].description}`);
      fields[name] = value;
    }

    const existing = input.id !== undefined ? await this.find(account, { id: input.id }) : await this.find(account, { type: input.type });
    if (existing && existing.type !== input.type) throw new CustomerError("invalid_field", `customer ${existing.id} has type ${existing.type}`);

    const merged = Object.fromEntries(
      (Object.keys(FIELDS) as FieldName[]).map((name) => [name, fields[name] ?? (existing ? (existing[COLUMN[name]] as string | null) : null)]),
    ) as Record<FieldName, string | null>;

    const bankChanged = !existing || merged.bank_number !== existing.bankNumber || merged.bank_account_number !== existing.bankAccountNumber;
    const checked = await this.#assess(input.type, merged, bankChanged ? null : existing);

    const id = existing?.id ?? newId("cu");
    const { rows } = await this.#o.db.query(
      `insert into sep12_customers (id, account, type, first_name, last_name, email_address, bank_number, bank_account_number,
         bank_name, bank_account_name, status, message)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (id) do update set first_name = excluded.first_name, last_name = excluded.last_name,
         email_address = excluded.email_address, bank_number = excluded.bank_number,
         bank_account_number = excluded.bank_account_number, bank_name = excluded.bank_name,
         bank_account_name = excluded.bank_account_name, status = excluded.status, message = excluded.message,
         updated_at = now()
       returning *`,
      [
        id,
        account,
        input.type,
        merged.first_name,
        merged.last_name,
        merged.email_address,
        merged.bank_number,
        merged.bank_account_number,
        checked.bankName,
        checked.accountName,
        checked.status,
        checked.message,
      ],
    );
    return toCustomer(rows[0] as Row);
  }

  /** Deletes every customer the account owns. Customers already used by a transaction are kept, and say so. */
  async delete(account: string): Promise<{ deleted: number; kept: number }> {
    const { rowCount } = await this.#o.db.query(
      `delete from sep12_customers c where c.account = $1
       and not exists (select 1 from sep_transactions t where t.customer_id = c.id or t.sender_id = c.id)`,
      [account],
    );
    const { rows } = await this.#o.db.query("select count(*)::int as n from sep12_customers where account = $1", [account]);
    return { deleted: rowCount ?? 0, kept: Number((rows[0] as { n: number }).n) };
  }

  async #assess(
    type: CustomerType,
    merged: Record<FieldName, string | null>,
    unchanged: CustomerRow | null,
  ): Promise<{ status: CustomerStatus; message: string | null; bankName: string | null; accountName: string | null }> {
    const missing = REQUIRED[type].filter((name) => merged[name] === null);
    if (missing.length) return { status: "NEEDS_INFO", message: `missing: ${missing.join(", ")}`, bankName: null, accountName: null };
    if (merged.bank_number === null || merged.bank_account_number === null) return { status: "ACCEPTED", message: null, bankName: null, accountName: null };
    if (unchanged?.status === "ACCEPTED") {
      return { status: "ACCEPTED", message: null, bankName: unchanged.bankName, accountName: unchanged.bankAccountName };
    }
    try {
      const bankName = await this.#o.bankName(merged.bank_number);
      const resolved = await this.#o.rail.resolveAccount(merged.bank_number, merged.bank_account_number);
      return { status: "ACCEPTED", message: null, bankName, accountName: resolved.accountName };
    } catch (error) {
      if (error instanceof BankRailError && (error.code === "invalid_request" || error.code === "rejected")) {
        return { status: "NEEDS_INFO", message: "the bank could not find this account; check bank_number and bank_account_number", bankName: null, accountName: null };
      }
      if (error instanceof Error && error.name === "QuoteError") {
        return { status: "NEEDS_INFO", message: error.message, bankName: null, accountName: null };
      }
      throw error;
    }
  }
}

/** The SEP-12 GET /customer body. Account numbers are shown masked. */
export function customerBody(type: CustomerType, customer: CustomerRow | null) {
  const required = REQUIRED[type];
  const optional = optionalFor(type);
  const spec = (name: FieldName) => ({ type: "string", description: FIELDS[name].description, ...(optional.includes(name) ? { optional: true } : {}) });
  const all = [...required, ...optional];
  if (!customer) {
    return { status: "NEEDS_INFO", fields: Object.fromEntries(all.map((n) => [n, spec(n)])) };
  }
  const provided = all.filter((name) => customer[COLUMN[name]] !== null);
  const missing = all.filter((name) => customer[COLUMN[name]] === null);
  // Every provided value passed its format check. Only a bank account the
  // bank could not find is refused, and it says why.
  const bankRefused = customer.status === "NEEDS_INFO" && required.every((name) => customer[COLUMN[name]] !== null) && customer.message !== null;
  const fieldState = (name: FieldName) =>
    bankRefused && (name === "bank_number" || name === "bank_account_number") ? { status: "REJECTED", error: customer.message } : { status: "ACCEPTED" };
  return {
    id: customer.id,
    status: customer.status,
    ...(missing.length ? { fields: Object.fromEntries(missing.map((n) => [n, spec(n)])) } : {}),
    provided_fields: Object.fromEntries(provided.map((n) => [n, { ...spec(n), ...fieldState(n) }])),
    ...(customer.message ? { message: customer.message } : {}),
    ...(customer.bankAccountName
      ? {
          payline_bank: {
            code: customer.bankNumber,
            name: customer.bankName,
            account_number: customer.bankAccountNumber ? maskAccount(customer.bankAccountNumber) : null,
            account_name: customer.bankAccountName,
          },
        }
      : {}),
  };
}
