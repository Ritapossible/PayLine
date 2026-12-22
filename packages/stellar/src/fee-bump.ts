// Fee bumps for Soroban transactions whose storage rent is above what a plain
// transaction's fee (a uint32 of stroops) can carry. Browser-safe: it imports
// nothing but the Stellar SDK, so the web app can use it to sign in Freighter.
import { BASE_FEE, FeeBumpTransaction, SorobanDataBuilder, Transaction, TransactionBuilder, rpc, type Keypair } from "@stellar/stellar-sdk";

/** The largest fee a plain Stellar transaction can carry (a uint32 of stroops). */
export const MAX_TX_FEE = 4_294_967_295n;

/**
 * Assembles a simulated transaction the way the network will take it. When its fee
 * fits in a plain transaction (a uint32 of stroops) this is the SDK's assembly. When
 * storage rent pushes it above that, the transaction declares the full resource fee
 * (10% headroom; unused resource fee is refunded) and carries MAX_TX_FEE, which the
 * SDK's builder refuses, so it is set on the envelope; it must then be sent inside a
 * fee bump (an int64 fee, see feeBump). Nothing is signed.
 */
export function assembleForNetwork(
  raw: Transaction,
  simulation: rpc.Api.SimulateTransactionSuccessResponse,
  networkPassphrase: string,
): { tx: Transaction; needsFeeBump: boolean } {
  const resourceFee = BigInt(simulation.minResourceFee);
  if (resourceFee + BigInt(raw.fee) <= MAX_TX_FEE) {
    return { tx: rpc.assembleTransaction(raw, simulation).build(), needsFeeBump: false };
  }
  const declared = resourceFee + resourceFee / 10n;
  const placeholder = new SorobanDataBuilder(simulation.transactionData.build()).setResourceFee("0").build();
  const inner = TransactionBuilder.cloneFrom(raw, { fee: raw.fee, sorobanData: placeholder, networkPassphrase }).build();
  const envelope = inner.toEnvelope() as unknown as { v1: { tx: { fee: number; ext: { sorobanData: { resourceFee: bigint } } } }; toXDR(format: "base64"): string };
  envelope.v1.tx.ext.sorobanData.resourceFee = declared;
  envelope.v1.tx.fee = Number(MAX_TX_FEE);
  return { tx: new Transaction(envelope.toXDR("base64"), networkPassphrase), needsFeeBump: true };
}

/** Whether a transaction's declared fees can only be paid inside a fee bump. */
export function needsFeeBump(tx: Transaction): boolean {
  const envelope = tx.toEnvelope() as unknown as { v1?: { tx: { ext: { sorobanData?: { resourceFee: bigint } } } } };
  const declared = envelope.v1?.tx.ext.sorobanData?.resourceFee;
  return declared !== undefined && BigInt(declared) >= BigInt(tx.fee);
}

/**
 * The fee bump that pays for a signed over-cap transaction, unsigned. The bump's fee is
 * per operation, counting the inner one and the bump itself; inclusion is the inner
 * transaction's base fee per operation.
 */
export function feeBump(signedInner: Transaction, feeSource: string, networkPassphrase: string, inclusion = BigInt(BASE_FEE)): FeeBumpTransaction {
  const envelope = signedInner.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: { resourceFee: bigint } } } } };
  const declared = BigInt(envelope.v1.tx.ext.sorobanData.resourceFee);
  const perOp = (declared + inclusion * 2n + 1n) / 2n;
  return TransactionBuilder.buildFeeBumpTransaction(feeSource, perOp.toString(), signedInner, networkPassphrase);
}

/** Assembles and signs a simulated transaction; over the cap, it comes back in a fee bump the signer pays. */
export function signForNetwork(
  raw: Transaction,
  simulation: rpc.Api.SimulateTransactionSuccessResponse,
  signer: Keypair,
  networkPassphrase: string,
): Transaction | FeeBumpTransaction {
  const { tx, needsFeeBump: bump } = assembleForNetwork(raw, simulation, networkPassphrase);
  tx.sign(signer);
  if (!bump) return tx;
  const wrapped = feeBump(tx, signer.publicKey(), networkPassphrase, BigInt(raw.fee));
  wrapped.sign(signer);
  return wrapped;
}

/** The transaction a signed envelope carries: itself, or the one inside a fee bump. */
export function innerOf(tx: Transaction | FeeBumpTransaction): Transaction {
  return tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
}

