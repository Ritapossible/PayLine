/**
 * The live bank-proof check on /judge. It asks two contracts on Stellar
 * testnet about one payout, by simulation only (nothing is signed):
 * - payline_bank_proof.proof(source): the Nomba transfer the attestor saw,
 *   stored after the contract checked the attestor's signature over it.
 * - payline_registry.receipt(source): the receipt that transfer paid.
 * The amounts must agree; the contract refused the claim otherwise.
 */
import { Account, BASE_FEE, Contract, Networks, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { BANK_PROOF, REGISTRY } from "./evidence";
import { units } from "./reserves";
import { RPC_URL } from "./zk-check";

export interface BankProofResult {
  readonly contractId: string;
  readonly registryId: string;
  readonly payout: string;
  readonly transferRef: string;
  /** What Nomba answered, as signed by the attestor. */
  readonly code: string;
  readonly description: string;
  readonly status: string;
  readonly transferId: string;
  readonly provedNgn: string;
  readonly receiptNgn: string;
  readonly amountsMatch: boolean;
  readonly attestor: string;
  readonly observedAt: string;
  readonly provedAtLedger: number;
  readonly claimId: string;
  readonly latestLedger: number;
  readonly checkedAt: string;
}

interface RawProof {
  code: string;
  description: string;
  status: string;
  transfer_id: string;
  amount_kobo: bigint;
  claim_id: Uint8Array;
  attestor: Uint8Array;
  observed_at: bigint;
  ledger: number;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

export function payoutSource(id: bigint): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Payout"), nativeToScVal(id, { type: "u64" })]);
}

async function view(server: rpc.Server, contractId: string, method: string, args: xdr.ScVal[]): Promise<{ value: unknown; ledger: number }> {
  const source = new Account(REGISTRY.treasury, "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}() failed: ${sim.error}`);
  const retval = sim.result?.retval;
  if (retval === undefined) throw new Error(`${method}() returned nothing`);
  return { value: scValToNative(retval), ledger: sim.latestLedger };
}

/** Reads the proof and the receipt for the live run's payout. Throws if either cannot be read. */
export async function checkBankProof(server = new rpc.Server(RPC_URL)): Promise<BankProofResult> {
  const source = payoutSource(BANK_PROOF.payoutId);
  const [proof, receipt] = await Promise.all([
    view(server, BANK_PROOF.contractId, "proof", [source]),
    view(server, REGISTRY.contractId, "receipt", [source]),
  ]);
  if (proof.value === null || proof.value === undefined) throw new Error("payline_bank_proof holds no proof for this payout");
  const p = proof.value as RawProof;
  const ngnOut = (receipt.value as { ngn_out: bigint }).ngn_out;
  return {
    contractId: BANK_PROOF.contractId,
    registryId: REGISTRY.contractId,
    payout: `Payout(${BANK_PROOF.payoutId})`,
    transferRef: BANK_PROOF.transferRef,
    code: p.code,
    description: p.description,
    status: p.status,
    transferId: p.transfer_id,
    provedNgn: units(p.amount_kobo, 2),
    receiptNgn: units(ngnOut, 2),
    amountsMatch: p.amount_kobo === ngnOut,
    attestor: `0x${hex(p.attestor)}`,
    observedAt: new Date(Number(p.observed_at) * 1000).toISOString(),
    provedAtLedger: Number(p.ledger),
    claimId: `0x${hex(p.claim_id)}`,
    latestLedger: proof.ledger,
    checkedAt: new Date().toISOString(),
  };
}
