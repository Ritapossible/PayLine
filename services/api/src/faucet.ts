// The in-app faucet: test USDC for passkey wallets (testnet only).
//
// Circle's faucet pays ordinary Stellar accounts (G...), so a passkey wallet,
// which is a contract (C...), cannot claim from it. This sends a fixed amount
// of test USDC from a small faucet account of PayLine's own, straight to the
// signed-in person's own passkey wallet:
//   - the caller chooses nothing: not the wallet (it is the one PayLine made
//     for them), not the amount;
//   - at most one claim per person and per wallet per rolling 24 hours, and a
//     total per rolling 24 hours for everyone, all counted in Postgres under
//     one lock, so copies of the API cannot both take the last of it;
//   - the faucet key holds test USDC and XLM only and is used for nothing else.
import { Address, nativeToScVal, type Keypair } from "@stellar/stellar-sdk";
import { withTransaction, type Db } from "@payline/db";
import { call, invoke, read } from "@payline/stellar";
import type { Session } from "./accounts.js";
import { ApiError } from "./errors.js";

export interface FaucetLimits {
  /** USDC sent per claim, in 7-decimal units. */
  readonly perClaim: bigint;
  /** Most USDC sent to everyone per rolling 24 hours, in 7-decimal units. */
  readonly perDay: bigint;
}

export interface FaucetOptions {
  readonly db: Db;
  readonly signer: Keypair;
  /** The USDC Stellar Asset Contract. */
  readonly usdc: string;
  readonly limits: FaucetLimits;
  readonly now?: () => Date;
  /** Sends `amount` USDC to `wallet` and returns the transaction hash. Tests replace it. */
  readonly send?: (wallet: string, amount: bigint) => Promise<string>;
  /** The faucet's USDC balance. Tests replace it. */
  readonly balance?: () => Promise<bigint>;
}

export interface FaucetStatus {
  /** The person's ready passkey wallet; null if they have none. */
  readonly wallet: string | null;
  readonly perClaim: bigint;
  /** When this person may claim again; null if now. */
  readonly nextClaimAt: Date | null;
  /** False when today's total for everyone is used up or the faucet is short. */
  readonly available: boolean;
}

export interface FaucetClaim {
  readonly wallet: string;
  readonly amount: bigint;
  readonly txHash: string;
  readonly nextClaimAt: Date;
}

const DAY_MS = 86_400_000;

export class FaucetService {
  readonly #o: FaucetOptions;

  constructor(options: FaucetOptions) {
    this.#o = options;
  }

  get account(): string {
    return this.#o.signer.publicKey();
  }

  get limits(): FaucetLimits {
    return this.#o.limits;
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  async #wallet(userId: string): Promise<string | null> {
    const { rows } = await this.#o.db.query<{ contract_id: string | null }>(
      "select contract_id from passkey_wallets where user_id = $1 and status = 'ready'",
      [userId],
    );
    return rows[0]?.contract_id ?? null;
  }

  async balance(): Promise<bigint> {
    if (this.#o.balance) return this.#o.balance();
    const raw = await read(this.account, this.#o.usdc, "balance", nativeToScVal(Address.fromString(this.account)));
    return BigInt(raw as bigint | number);
  }

  async status(session: Session): Promise<FaucetStatus> {
    const wallet = await this.#wallet(session.userId);
    const since = new Date(this.#now().getTime() - DAY_MS);
    const { rows } = await this.#o.db.query<{ last_mine: Date | null; total: string }>(
      `select max(created_at) filter (where user_id = $2 or wallet = $3) as last_mine, coalesce(sum(amount), 0)::text as total
         from faucet_claims where created_at > $1`,
      [since, session.userId, wallet ?? ""],
    );
    const last = rows[0]?.last_mine ?? null;
    const total = BigInt(rows[0]?.total ?? "0");
    const perClaim = this.#o.limits.perClaim;
    let available = total + perClaim <= this.#o.limits.perDay;
    if (available) available = await this.balance().then((b) => b >= perClaim, () => false);
    return { wallet, perClaim, nextClaimAt: last ? new Date(last.getTime() + DAY_MS) : null, available };
  }

  /** Sends the fixed amount to the person's own passkey wallet, or refuses with the reason. */
  async claim(session: Session): Promise<FaucetClaim> {
    const wallet = await this.#wallet(session.userId);
    if (!wallet) throw new ApiError("not_found", "create your passkey wallet first; the faucet pays only PayLine passkey wallets");
    const amount = this.#o.limits.perClaim;
    // One claim at a time for everyone: the counts stay exact, and the faucet account's
    // transactions never race for the same sequence number. The transfer is sent inside
    // the lock and recorded only once it has landed.
    return withTransaction(this.#o.db, async (client) => {
      await client.query("select pg_advisory_xact_lock(hashtextextended('payline:faucet', 0))");
      const now = this.#now();
      const since = new Date(now.getTime() - DAY_MS);
      const mine = await client.query<{ last: Date | null }>(
        "select max(created_at) as last from faucet_claims where created_at > $1 and (user_id = $2 or wallet = $3)",
        [since, session.userId, wallet],
      );
      const last = mine.rows[0]?.last;
      if (last) {
        const next = new Date(last.getTime() + DAY_MS);
        throw new ApiError("rate_limited", `this wallet already got test USDC today; claim again after ${next.toISOString()}`);
      }
      const total = await client.query<{ total: string }>("select coalesce(sum(amount), 0)::text as total from faucet_claims where created_at > $1", [since]);
      if (BigInt(total.rows[0]?.total ?? "0") + amount > this.#o.limits.perDay) {
        throw new ApiError("rate_limited", "the faucet has given out today's test USDC for everyone; try again later, or use Circle's faucet with a G... account");
      }
      if ((await this.balance()) < amount) {
        throw new ApiError("rate_limited", "the faucet is out of test USDC for now; try again later, or use Circle's faucet with a G... account");
      }
      const send = this.#o.send ?? ((to, units) => this.#transfer(to, units));
      let txHash: string;
      try {
        txHash = await send(wallet, amount);
      } catch (error) {
        throw new ApiError("chain_unavailable", `the test USDC was not sent: ${error instanceof Error ? error.message : String(error)}`);
      }
      await client.query("insert into faucet_claims (user_id, wallet, amount, tx_hash, created_at) values ($1, $2, $3, $4, $5)", [
        session.userId,
        wallet,
        amount,
        txHash,
        now,
      ]);
      return { wallet, amount, txHash, nextClaimAt: new Date(now.getTime() + DAY_MS) };
    });
  }

  async #transfer(wallet: string, amount: bigint): Promise<string> {
    const from = nativeToScVal(Address.fromString(this.account));
    const to = nativeToScVal(Address.fromString(wallet));
    const op = call(this.#o.usdc, "transfer", from, to, nativeToScVal(amount, { type: "i128" }));
    return (await invoke(this.#o.signer, op)).hash;
  }
}
