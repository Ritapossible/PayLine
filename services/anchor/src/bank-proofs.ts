/**
 * Puts zkTLS bank proofs on chain. Each transfer the bank accepted through
 * the attestor left a signed claim in bank_proof; this step hands it to
 * payline_bank_proof's prove_transfer, which checks the attestor's signature
 * and binds the claim to the receipt (docs/BANK_PROOF.md).
 *
 * Best effort, like the private-receipt commit: the payout moves on whether
 * or not its proof is on chain yet. A busy chain or a network error waits for
 * the next tick; a claim the contract refuses is recorded and not retried.
 */
import type { Keypair, xdr } from "@stellar/stellar-sdk";
import { BankProofFormatError, transferClaimFromProof, type ReclaimProof } from "@payline/bank-rail";
import { BankProofError, payoutSource, payrollSource, registryErrorCode, transferClaim } from "@payline/stellar";
import { big, type Db } from "./db/index.js";
import { ChainBusy, SimulationRefused, type Chain } from "./chain.js";

export interface BankProofSubmitterOptions {
  readonly db: Db;
  readonly chain: Pick<Chain, "once" | "prepareContractCall">;
  readonly contractId: string;
  /** Pays the fee; prove_transfer needs no particular signer. */
  readonly submitter: Keypair;
  readonly log?: (message: string) => void;
}

interface Due {
  readonly table: "payouts" | "payroll_legs";
  readonly id: string;
  readonly source: xdr.ScVal;
  readonly transferRef: string;
  readonly proof: ReclaimProof;
  readonly amountKobo: bigint;
}

const BATCH = 20;

/** Rows holding a proof that is neither on chain nor refused. */
const dueClause = (t: string) =>
  `${t}.bank_proof is not null and ${t}.bank_proof_tx is null and ${t}.bank_proof_error is null and ${t}.transfer_ref is not null`;

export class BankProofSubmitter {
  readonly #o: BankProofSubmitterOptions;

  constructor(options: BankProofSubmitterOptions) {
    this.#o = options;
  }

  async tick(): Promise<void> {
    for (const due of await this.#due()) {
      try {
        await this.#submit(due);
      } catch (error) {
        if (error instanceof ChainBusy) return; // the next tick picks up where this one stopped
        this.#o.log?.(`${due.id}: bank proof will retry: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  async #due(): Promise<Due[]> {
    const payouts = await this.#o.db.query<{ id: string; mux_id: string; transfer_ref: string; bank_proof: ReclaimProof; amount_kobo: string }>(
      `select p.id, p.mux_id, p.transfer_ref, p.bank_proof, q.amount_kobo
       from payouts p join quotes q on q.id = p.quote_id
       where ${dueClause("p")}
       order by p.updated_at limit $1`,
      [BATCH],
    );
    const legs = await this.#o.db.query<{ id: string; run_id: string; payee_id: number; transfer_ref: string; bank_proof: ReclaimProof; amount_kobo: string }>(
      `select l.id, l.run_id, l.payee_id, l.transfer_ref, l.bank_proof, q.amount_kobo
       from payroll_legs l join quotes q on q.id = l.quote_id
       where ${dueClause("l")}
       order by l.updated_at limit $1`,
      [BATCH],
    );
    return [
      ...payouts.rows.map((r) => ({
        table: "payouts" as const,
        id: r.id,
        source: payoutSource(big(r.mux_id)),
        transferRef: r.transfer_ref,
        proof: r.bank_proof,
        amountKobo: big(r.amount_kobo),
      })),
      ...legs.rows.map((r) => ({
        table: "payroll_legs" as const,
        id: r.id,
        source: payrollSource(big(r.run_id), Number(r.payee_id)),
        transferRef: r.transfer_ref,
        proof: r.bank_proof,
        amountKobo: big(r.amount_kobo),
      })),
    ];
  }

  async #submit(due: Due): Promise<void> {
    let claim: xdr.ScVal;
    try {
      claim = transferClaim(transferClaimFromProof(due.proof, { reference: due.transferRef, amountKobo: due.amountKobo }));
    } catch (error) {
      if (error instanceof BankProofFormatError) return this.#refused(due, `the proof does not describe this transfer: ${error.message}`);
      throw error;
    }
    let tx: string;
    try {
      tx = await this.#o.chain.once(due.id, "bank_proof", () =>
        this.#o.chain.prepareContractCall(this.#o.submitter, this.#o.contractId, "prove_transfer", [due.source, claim]),
      );
    } catch (error) {
      if (!(error instanceof SimulationRefused)) throw error;
      const code = registryErrorCode(error.message);
      if (code === BankProofError.ProofExists) {
        tx = "proved-earlier";
      } else if (code !== null) {
        return this.#refused(due, `payline_bank_proof refused the claim (contract error #${code})`);
      } else {
        throw error;
      }
    }
    await this.#o.db.query(`update ${due.table} set bank_proof_tx = $2 where id = $1`, [due.id, tx]);
    this.#o.log?.(`${due.id}: bank transfer proved on chain (${tx})`);
  }

  async #refused(due: Due, reason: string): Promise<void> {
    await this.#o.db.query(`update ${due.table} set bank_proof_error = $2 where id = $1`, [due.id, reason]);
    this.#o.log?.(`${due.id}: bank proof not recorded: ${reason}`);
  }
}
