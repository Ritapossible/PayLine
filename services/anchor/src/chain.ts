import {
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  rpc,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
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

/** The network could not take the transaction right now; try again on the next tick. */
export class ChainBusy extends Error {
  override readonly name = "ChainBusy";
}

const TX_TIMEOUT_SECONDS = 60;
/** After max_time plus this margin, a transaction that never landed can no longer land. */
const DROP_GRACE_MS = 15_000;
const FEE = (BigInt(BASE_FEE) * 10n).toString();

export interface ChainOptions {
  readonly db: Db;
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  readonly now?: () => number;
}

export class Chain {
  readonly #o: ChainOptions;

  constructor(options: ChainOptions) {
    this.#o = options;
  }

  /** Builds, simulates, assembles and signs one contract call. Nothing is submitted. */
  async prepareContractCall(signer: Keypair, contractId: string, method: string, args: xdr.ScVal[]): Promise<Transaction> {
    const source = await this.#o.server.getAccount(signer.publicKey());
    const raw = new TransactionBuilder(source, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
    const simulation = await this.#o.server.simulateTransaction(raw);
    if (rpc.Api.isSimulationError(simulation)) throw new SimulationRefused(simulation.error);
    const prepared = rpc.assembleTransaction(raw, simulation).build();
    prepared.sign(signer);
    return prepared;
  }

  /** Builds and signs a USDC payment. Nothing is submitted. */
  async preparePayment(signer: Keypair, destination: string, asset: Asset, amountUnits: bigint): Promise<Transaction> {
    if (amountUnits <= 0n) throw new Error("payment amount must be positive");
    const source = await this.#o.server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(source, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(Operation.payment({ destination, asset, amount: formatUnits(amountUnits, USDC_DECIMALS) }))
      .setTimeout(TX_TIMEOUT_SECONDS)
      .build();
    tx.sign(signer);
    return tx;
  }

  /** Simulates a read-only contract call and returns the raw result. */
  async read(source: string, contractId: string, method: string, args: xdr.ScVal[]): Promise<xdr.ScVal | undefined> {
    const account = await this.#o.server.getAccount(source);
    const tx = new TransactionBuilder(account, { fee: FEE, networkPassphrase: this.#o.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const simulation = await this.#o.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(simulation)) throw new SimulationRefused(simulation.error);
    return simulation.result?.retval;
  }

  /** When a ledger closed. Payroll legs use it to check a receipt landed before its quote expired. */
  async ledgerCloseTime(sequence: number): Promise<Date> {
    const { ledgers } = await this.#o.server.getLedgers({ startLedger: sequence, pagination: { limit: 1 } });
    const ledger = ledgers[0];
    if (ledger?.sequence !== sequence) throw new ChainBusy(`ledger ${sequence} is not available from RPC yet`);
    return new Date(Number(ledger.ledgerCloseTime) * 1000);
  }

  /**
   * Runs one on-chain step for `subject` exactly once.
   *
   * The signed envelope is stored before it is submitted. If the process dies
   * at any point, the next call finds the stored envelope and either confirms
   * it landed, resubmits the same bytes, or (only once its time bounds have
   * passed and it is provably dead) builds a replacement. Two different
   * transactions for the same step can never both land.
   */
  async once(subject: string, kind: string, prepare: () => Promise<Transaction>): Promise<string> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { rows } = await this.#o.db.query<{ tx_hash: string; envelope_xdr: string; max_time: Date; status: string }>(
        `select tx_hash, envelope_xdr, max_time, status from chain_ops
         where subject = $1 and kind = $2 and status in ('prepared', 'succeeded', 'failed')`,
        [subject, kind],
      );
      const op = rows[0];
      if (op?.status === "succeeded") return op.tx_hash;
      if (op?.status === "failed") throw new ChainOpFailed(`${kind} for ${subject} failed on-chain`, op.tx_hash);

      let hash: string;
      let envelope: string;
      if (op) {
        hash = op.tx_hash;
        envelope = op.envelope_xdr;
        const landed = await this.#status(hash);
        if (landed !== "missing") return this.#settle(hash, landed, subject, kind);
        if (this.#now() > op.max_time.getTime() + DROP_GRACE_MS) {
          await this.#mark(hash, "dropped", "expired without landing");
          continue;
        }
      } else {
        const tx = await prepare();
        hash = Buffer.from(tx.hash()).toString("hex");
        envelope = tx.toXDR();
        const maxTime = new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000);
        const inserted = await this.#o.db.query(
          `insert into chain_ops (subject, kind, tx_hash, envelope_xdr, max_time, status)
           values ($1, $2, $3, $4, $5, 'prepared') on conflict do nothing`,
          [subject, kind, hash, envelope, maxTime],
        );
        if (inserted.rowCount === 0) continue; // another worker stored one first; use theirs
      }

      const sent = await this.#o.server.sendTransaction(TransactionBuilder.fromXDR(envelope, this.#o.networkPassphrase));
      if (sent.status === "ERROR") {
        const code = sent.errorResult?.result.type ?? "unknown";
        if (code === "txBadSeq" || code === "txTooLate") {
          await this.#mark(hash, "dropped", code);
          continue;
        }
        await this.#mark(hash, "failed", code);
        throw new ChainOpFailed(`${kind} for ${subject} was rejected: ${code}`, hash);
      }
      if (sent.status === "TRY_AGAIN_LATER") throw new ChainBusy(`${kind} for ${subject}: network busy`);

      const final = await this.#o.server.pollTransaction(hash, { attempts: 30, sleepStrategy: () => 1_000 });
      if (final.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        throw new ChainBusy(`${kind} for ${subject}: not confirmed yet`);
      }
      return this.#settle(hash, final.status === rpc.Api.GetTransactionStatus.SUCCESS ? "success" : "failed", subject, kind);
    }
    throw new ChainBusy(`${kind} for ${subject}: could not get a transaction to land`);
  }

  async #status(hash: string): Promise<"success" | "failed" | "missing"> {
    const result = await this.#o.server.getTransaction(hash);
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
