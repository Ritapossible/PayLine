import { createHmac } from "node:crypto";

const NUBAN = /^\d{10}$/;
const BANK_CODE = /^[0-9A-Za-z]{3,10}$/;

export class BankRefError extends Error {
  override readonly name = "BankRefError";
}

/**
 * The on-chain reference for a Nigerian bank account.
 *
 * A NUBAN is only 10 digits, so a plain hash could be reversed by trying all
 * 10^10 numbers. The reference is therefore an HMAC under a server-held key:
 * stable for matching, useless to anyone reading the chain.
 */
export function bankRef(secret: string | Buffer, bankCode: string, accountNumber: string): Buffer {
  if (Buffer.byteLength(secret) < 32) throw new BankRefError("bank reference key must be at least 32 bytes");
  if (!BANK_CODE.test(bankCode)) throw new BankRefError("invalid bank code");
  if (!NUBAN.test(accountNumber)) throw new BankRefError("account number must be 10 digits");
  return createHmac("sha256", secret).update(`payline:bank:v1:${bankCode}:${accountNumber}`).digest();
}

/** "0123456789" becomes "******6789" for display and logs. */
export function maskAccount(accountNumber: string): string {
  return accountNumber.length <= 4 ? "****" : `${"*".repeat(accountNumber.length - 4)}${accountNumber.slice(-4)}`;
}
