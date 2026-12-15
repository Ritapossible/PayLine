import { BankRailError, type Bank, type BankRail, type ResolvedAccount } from "@payline/bank-rail";
import { ApiError } from "./errors.js";

const LIST_TTL_MS = 60 * 60_000;

/** Bank list (cached for an hour) and account-name checks, straight from the bank rail. */
export class Banks {
  readonly #rail: BankRail;
  #list: { banks: readonly Bank[]; at: number } | null = null;
  #loading: Promise<readonly Bank[]> | null = null;

  constructor(rail: BankRail) {
    this.#rail = rail;
  }

  list(): Promise<readonly Bank[]> {
    if (this.#list && Date.now() - this.#list.at < LIST_TTL_MS) return Promise.resolve(this.#list.banks);
    if (this.#loading) return this.#loading;
    const loading = this.#rail
      .listBanks()
      .then((banks) => {
        const sorted = [...banks].sort((a, b) => a.name.localeCompare(b.name));
        this.#list = { banks: sorted, at: Date.now() };
        return sorted;
      })
      .catch((error: unknown) => {
        // Serve a stale list rather than nothing while the provider is down.
        if (this.#list) return this.#list.banks;
        throw bankError(error);
      })
      .finally(() => {
        this.#loading = null;
      });
    this.#loading = loading;
    return loading;
  }

  async resolve(bankCode: string, accountNumber: string): Promise<ResolvedAccount & { bankName: string }> {
    const bank = (await this.list()).find((b) => b.code === bankCode);
    if (!bank) throw new ApiError("invalid_request", `unknown bank code ${bankCode}; see GET /v1/banks`);
    try {
      return { ...(await this.#rail.resolveAccount(bankCode, accountNumber)), bankName: bank.name };
    } catch (error) {
      throw bankError(error);
    }
  }
}

export function bankError(error: unknown): unknown {
  if (!(error instanceof BankRailError)) return error;
  if (error.code === "invalid_request") return new ApiError("invalid_request", error.message);
  if (error.code === "rejected") return new ApiError("account_not_found", "the bank could not find this account");
  return new ApiError("bank_unavailable", "the bank provider is unavailable; try again");
}
