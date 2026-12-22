import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Horizon,
  Keypair,
  NotFoundError,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  FeeBumpTransaction,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import { innerOf, signForNetwork } from "@payline/stellar";
import { formatUnits, USDC_DECIMALS } from "@payline/shared";
import type { Db } from "./db/index.js";

/** Simulation refused the call before anything was signed or stored. */
export class SimulationRefused extends Error {
  override readonly name = "SimulationRefused";
}

/** The transaction landed and failed on-chain. A person must look at it. */
export class ChainOpFailed extends Error {
  override readonly name = "ChainOpFailed";
  constructor(
    message: string,
    readonly txHash: string,
  ) {
    super(message);
  }
}

/** The network could not take the transaction right now, or it is not yet sure what happened to it; try again on the next tick. */
export class ChainBusy extends Error {
  override readonly name = "ChainBusy";
}

/**
 * The network refused the transaction when it was sent: it never landed and
 * nothing moved. A new one may be built, but the same refusal (an account
 * with no trustline, say) usually comes back, so callers count these.
 */
export class ChainRejected extends Error {
  override readonly name = "ChainRejected";
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Refusals that say nothing about the transaction itself: the fee market or the fee account. */
const BUSY_CODES = new Set(["txInsufficientFee", "txInsufficientBalance"]);
/** Refusals of a transaction that can never land as built; a replacement may. */
const REBUILD_CODES = new Set(["txBadSeq", "txTooLate"]);

const TRANSPORT_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "ERR_NETWORK",
  "ERR_BAD_RESPONSE",
]);

/**
 * Whether an error from RPC, Horizon or fetch means the service could not be
 * reached or answered 5xx/429: nothing about the request is known, and asking
 * again later is safe. A JSON-RPC answer (account not found, a simulation
 * error) is not transport trouble.
 */
export function isTransportError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const x = e as { name?: unknown; code?: unknown; message?: unknown; response?: { status?: unknown }; status?: unknown };
    if (x.name === "AbortError" || x.name === "TimeoutError") return true;
    if (typeof x.code === "string" && TRANSPORT_CODES.has(x.code)) return true;
    const status = typeof x.response?.status === "number" ? x.response.status : typeof x.status === "number" ? x.status : undefined;
    if (status !== undefined && (status === 429 || status >= 500)) return true;
    if (typeof x.message === "string" && /fetch failed|socket hang up|network error|timeout of \d+ms exceeded|getaddrinfo|ECONN|ETIMEDOUT/i.test(x.message)) return true;
  }
  return false;
}

/**
 * The ledger's full transaction history (Horizon), used only to prove that a
 * transaction RPC no longer knows about never landed before a replacement is
 * built. Classic payments are not deduplicated on chain, so guessing wrong
 * here pays twice.
 */
export interface TxHistory {
  /** Whether the transaction is in the history. Throws when the history cannot answer. */
  lookup(hash: string): Promise<"success" | "failed" | "missing">;
  /** When the newest and the oldest ledger the history holds closed. */
  coverage(): Promise<{ readonly latestClosedAt: Date; readonly elderClosedAt: Date }>;
}

const TX_TIMEOUT_SECONDS = 60;
/** After max_time plus this margin, a transaction that never landed can no longer land. */
const DROP_GRACE_MS = 15_000;
const FEE = (BigInt(BASE_FEE) * 10n).toString();

export interface ChainOptions {
  readonly db: Db;
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  /** Needed to replace a transaction that was sent once and that RPC no longer knows; without it the step waits. */
  readonly history?: TxHistory;
  readonly now?: () => number;
}

/** Runs one RPC or Horizon call; transport trouble becomes ChainBusy so the step retries on the next tick. */
async function network<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (isTransportError(error)) throw new ChainBusy(`${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    throw error;
  }
}

/** A history that cannot answer leaves the step waiting, whatever the reason. */
async function unsure<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new ChainBusy(`${what}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The full history as SDF's (or any full-history) Horizon serves it. */
export function horizonHistory(horizon: Horizon.Server, horizonUrl: string, timeoutMs = 15_000): TxHistory {
  return {
    async lookup(hash) {
      try {
        const record = await horizon.transactions().transaction(hash).call();
        return record.successful ? "success" : "failed";
      } catch (error) {
        if (error instanceof NotFoundError) return "missing";
        throw error;
      }
    },
    async coverage() {
      const res = await fetch(`${horizonUrl.replace(/\/+$/, "")}/`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`Horizon root answered HTTP ${res.status}`);
      const root = (await res.json()) as { history_latest_ledger_closed_at?: string; history_elder_ledger?: number };
      const latest = Date.parse(root.history_latest_ledger_closed_at ?? "");
      if (!Number.isFinite(latest) || typeof root.history_elder_ledger !== "number") throw new Error("Horizon root has no history range");
      const elder = await horizon.ledgers().ledger(root.history_elder_ledger).call();
      const elderAt = Date.parse((elder as unknown as { closed_at?: string }).closed_at ?? "");
      if (!Number.isFinite(elderAt)) throw new Error("Horizon's oldest ledger has no close time");
      return { latestClosedAt: new Date(latest), elderClosedAt: new Date(elderAt) };
    },
  };
}

interface StoredOp {
  readonly tx_hash: string;
  readonly envelope_xdr: string;
  readonly max_time: Date;
  readonly status: string;
  readonly created_at: Date;
}

/** A signed transaction ready to send: plain, or wrapped in a fee bump when rent is above a uint32 fee. */
export type SignedTx = Transaction | FeeBumpTransaction;

export class Chain {
  readonly #o: ChainOptions;

  constructor(options: ChainOptions) {
    this.#o = options;
  }

  /**
   * Builds, simulates, assembles and signs one contract call. Nothing is submitted.
   * When testnet's storage rent puts its fee above what a plain transaction can
   * carry, it comes back as a fee bump the signer pays (see signForNetwork).
   */
  async prepareContractCall(signer: Keypair, contractId: string, method: string, args: xdr.ScVal[]): Promise<SignedTx> {
    const source = await network("getAccount", () => this.#o.server.getAccount(signer.publicKey()));
    const raw = new TransactionBuilder(source, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
    const simulation = await network("simulateTransaction", () => this.#o.server.simulateTransaction(raw));
    if (rpc.Api.isSimulationError(simulation)) throw new SimulationRefused(simulation.error);
    return signForNetwork(raw, simulation, signer, this.#o.networkPassphrase);
  }

  /** Builds and signs a USDC payment. Nothing is submitted. */
  async preparePayment(signer: Keypair, destination: string, asset: Asset, amountUnits: bigint): Promise<Transaction> {
    if (amountUnits <= 0n) throw new Error("payment amount must be positive");
    const source = await network("getAccount", () => this.#o.server.getAccount(signer.publicKey()));
    const tx = new TransactionBuilder(source, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(Operation.payment({ destination, asset, amount: formatUnits(amountUnits, USDC_DECIMALS) }))
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
    tx.sign(signer);
    return tx;
  }

  /**
   * Builds and signs a USDC transfer to `to`: a classic payment to a G
   * account, or a call to the token's Stellar Asset Contract for a contract
   * wallet (C...), which a classic payment cannot reach. Nothing is submitted.
   */
  preparePayTo(signer: Keypair, to: string, asset: Asset, amountUnits: bigint): Promise<SignedTx> {
    if (StrKey.isValidContract(to)) {
      if (amountUnits <= 0n) throw new Error("payment amount must be positive");
      return this.prepareContractCall(signer, asset.contractId(this.#o.networkPassphrase), "transfer", [
        Address.fromString(signer.publicKey()).toScVal(),
        Address.fromString(to).toScVal(),
        nativeToScVal(amountUnits, { type: "i128" }),
      ]);
    }
    return this.preparePayment(signer, to, asset, amountUnits);
  }

  /** Simulates a read-only contract call and returns the raw result. */
  async read(source: string, contractId: string, method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | undefined> {
    const account = await network("getAccount", () => this.#o.server.getAccount(source));
    const tx = new TransactionBuilder(account, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const simulation = await network("simulateTransaction", () => this.#o.server.simulateTransaction(tx));
    if (rpc.Api.isSimulationError(simulation)) throw new SimulationRefused(simulation.error);
    return simulation.result?.retval;
  }

  /** When a ledger closed. Payroll legs use it to check a receipt landed before its quote expired. */
  async ledgerCloseTime(sequence: number): Promise<Date> {
    const { ledgers } = await network("getLedgers", () => this.#o.server.getLedgers({ startLedger: sequence, pagination: { limit: 1 } }));
    const ledger = ledgers[0];
    if (ledger?.sequence !== sequence) throw new ChainBusy(`ledger ${sequence} is not available from RPC yet`);
    return new Date(Number(ledger.ledgerCloseTime) * 1000);
  }

  /**
   * Runs one on-chain step for `subject` exactly once.
   *
   * The signed envelope is stored before it is submitted. If the process dies
   * at any point, the next call finds the stored envelope and either confirms
   * it landed, resubmits the same bytes, or (only once it is proved dead: its
   * time bounds have passed and the account's sequence or the full history
   * shows it never landed) builds a replacement. Two different transactions
   * for the same step can never both land. When it cannot be sure, it throws
   * ChainBusy and the step waits; it never guesses.
   *
   * ChainOpFailed: the transaction landed and failed on chain (final).
   * ChainRejected: the network refused it before it landed (nothing moved).
   * ChainBusy: try again later.
   */
  async once(subject: string, kind: string, prepare: () => Promise<SignedTx>): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { rows } = await this.#o.db.query<StoredOp>(
        `select tx_hash, envelope_xdr, max_time, status, created_at from chain_ops
         where subject = $1 and kind = $2 and status in ('prepared', 'succeeded', 'failed')`,
        [subject, kind],
      );
      const op = rows[0];
      if (op?.status === "succeeded") return op.tx_hash;
      if (op?.status === "failed") throw new ChainOpFailed(`${kind} for ${subject} failed on-chain`, op.tx_hash);

      let hash: string;
      let envelope: string;
      /** Built in this call and never sent before: a refusal now proves it can never land. */
      let fresh = false;
      if (op) {
        hash = op.tx_hash;
        envelope = op.envelope_xdr;
        const landed = await this.#status(hash);
        if (landed !== "missing") return this.#settle(hash, landed, subject, kind);
        if (this.#now() > op.max_time.getTime() + DROP_GRACE_MS) {
          const fate = await this.#fate(op);
          if (fate !== "dead") return this.#settle(hash, fate, subject, kind);
          await this.#mark(hash, "dropped", "expired without landing (proved)");
          continue;
        }
      } else {
        const tx = await prepare();
        hash = Buffer.from(tx.hash()).toString("hex");
        envelope = tx.toXDR();
        const maxTime = new Date(Number(innerOf(tx).timeBounds?.maxTime ?? 0) * 1000);
        const inserted = await this.#o.db.query(
          `insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status)
           values ($1, $2, $3, $4, $5, 'prepared') on conflict do nothing`,
          [subject, kind, hash, envelope, maxTime],
        );
        if (inserted.rowCount === 0) continue; // another worker stored one first; use theirs
        fresh = true;
      }

      const sent = await network("sendTransaction", () => this.#o.server.sendTransaction(TransactionBuilder.fromXDR(envelope, this.#o.networkPassphrase)));
      if (sent.status === "ERROR") {
        const code = sent.errorResult?.result.type ?? "unknown";
        if (!fresh && op) {
          // These bytes were sent before: a refusal now (txBadSeq above all) may mean they already
          // landed and RPC has not caught up. Only drop them once that is ruled out.
          if (this.#now() <= op.max_time.getTime() + DROP_GRACE_MS) {
            throw new ChainBusy(`${kind} for ${subject}: resend refused (${code}); waiting until it can no longer land`);
          }
          const fate = await this.#fate(op);
          if (fate !== "dead") return this.#settle(hash, fate, subject, kind);
        }
        await this.#mark(hash, "dropped", `refused when sent: ${code}`);
        if (REBUILD_CODES.has(code)) continue;
        if (BUSY_CODES.has(code)) throw new ChainBusy(`${kind} for ${subject}: refused for now (${code})`);
        throw new ChainRejected(`${kind} for ${subject} was refused: ${code}`, code);
      }
      if (sent.status === "TRY_AGAIN_LATER") throw new ChainBusy(`${kind} for ${subject}: network busy`);

      const final = await network("pollTransaction", () => this.#o.server.pollTransaction(hash, { attempts: 30, sleepStrategy: () => 1_000 }));
      if (final.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        throw new ChainBusy(`${kind} for ${subject}: not confirmed yet`);
      }
      return this.#settle(hash, final.status === rpc.Api.GetTransactionStatus.SUCCESS ? "success" : "failed", subject, kind);
    }
    throw new ChainBusy(`${kind} for ${subject}: could not get a transaction to land`);
  }

  /**
   * What became of a stored transaction whose time bounds have passed and
   * that RPC does not know: it landed (as the history shows), or it is dead.
   * Dead is proved two ways: the source account's sequence never reached the
   * transaction's (it cannot have run), or its sequence was used but the full
   * history, which covers every ledger from before the transaction was built
   * to after it expired, does not have it. Anything less throws ChainBusy.
   */
  async #fate(op: StoredOp): Promise<"success" | "failed" | "dead"> {
    // A fee bump's inner transaction holds the source and sequence number that decide its fate.
    const tx = innerOf(TransactionBuilder.fromXDR(op.envelope_xdr, this.#o.networkPassphrase));
    const expiredAt = op.max_time.getTime() + DROP_GRACE_MS;
    // A lagging RPC node could miss both the transaction and the sequence it used: trust its
    // account state only once it has closed a ledger after the transaction expired.
    const latest = await network("getLatestLedger", () => this.#o.server.getLatestLedger());
    if ((await this.ledgerCloseTime(latest.sequence)).getTime() <= expiredAt) {
      throw new ChainBusy(`${op.tx_hash}: RPC has not reached the ledger where it expired yet`);
    }
    const account = await network("getAccount", () => this.#o.server.getAccount(tx.source));
    if (BigInt(account.sequenceNumber()) < BigInt(tx.sequence)) return "dead";

    const history = this.#o.history;
    if (!history) throw new ChainBusy(`${op.tx_hash}: its sequence number was used, and no history is configured to show whether by this transaction`);
    const found = await unsure("history lookup", () => history.lookup(op.tx_hash));
    if (found !== "missing") return found;
    const { latestClosedAt, elderClosedAt } = await unsure("history coverage", () => history.coverage());
    if (latestClosedAt.getTime() <= expiredAt) throw new ChainBusy(`${op.tx_hash}: the history has not reached the ledger where it expired yet`);
    if (elderClosedAt.getTime() >= new Date(op.created_at).getTime() - 5 * 60_000) {
      throw new ChainBusy(`${op.tx_hash}: the history does not reach back to when it was built; a person must check it before anything is rebuilt`);
    }
    return "dead";
  }

  async #status(hash: string): Promise<"success" | "failed" | "missing"> {
    const result = await network("getTransaction", () => this.#o.server.getTransaction(hash));
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return "success";
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) return "failed";
    return "missing";
  }

  async #settle(hash: string, outcome: "success" | "failed", subject: string, kind: string): Promise<string> {
    if (outcome === "success") {
      await this.#mark(hash, "succeeded", null);
      return hash;
    }
    await this.#mark(hash, "failed", "failed on-chain");
    throw new ChainOpFailed(`${kind} for ${subject} failed on-chain`, hash);
  }

  async #mark(hash: string, status: "succeeded" | "failed" | "dropped", error: string | null): Promise<void> {
    await this.#o.db.query("update chain_ops set status = $2, error = $3, updated_at = now() where tx_hash = $1", [hash, status, error]);
  }

  #now(): number {
    return this.#o.now?.() ?? Date.now();
  }
}
