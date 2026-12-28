/**
 * The live proof-of-reserves check on /judge. It asks the hosted payline_registry
 * (the one payline.r3ta.xyz pays through, whose naira feed the VPS keeps fresh)
 * on Stellar testnet for two read-only views:
 * - reserves(): the USDC the anchor holds against what the contract says it
 *   still owes, for naira legs the bank has not yet confirmed or refunded.
 * - oracle_rate(): the naira per USDC that every naira receipt is checked
 *   against, from two SEP-40 feeds (docs/ORACLE.md).
 * Both are simulations through Soroban RPC: nothing is signed or submitted.
 */
import { Account, BASE_FEE, Contract, Networks, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { HOSTED_REGISTRY_ID, REGISTRY } from "./evidence";
import { RPC_URL } from "./zk-check";

/** Contract errors oracle_rate() can return when a feed cannot answer (RegistryError 24, 25). */
const ORACLE_REASONS: Record<number, string> = {
  24: "an oracle feed could not be read",
  25: "an oracle price is older than the contract allows",
};

export interface ReservesResult {
  readonly contractId: string;
  readonly anchor: string;
  /** Decimal strings: USDC with 7 places, naira with 2. */
  readonly heldUsdc: string;
  readonly owedUsdc: string;
  readonly owedNgn: string;
  readonly openReceipts: number;
  readonly covered: boolean;
  readonly oracle: { readonly available: true; readonly rate: string; readonly ngnPriceAt: string; readonly usdcPriceAt: string } | { readonly available: false; readonly reason: string };
  readonly latestLedger: number;
  readonly checkedAt: string;
}

/** A non-negative integer of `decimals` places as a decimal string, e.g. units(15n, 1) = "1.5". */
export function units(value: bigint, decimals: number): string {
  if (value < 0n) throw new RangeError("negative amount");
  const s = value.toString().padStart(decimals + 1, "0");
  return decimals === 0 ? s : `${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}

const isoSeconds = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();

/** The contract error number in a failed simulation, if it is one. */
export function contractErrorCode(message: string): number | null {
  const m = /Error\(Contract, #(\d+)\)/.exec(message);
  return m ? Number(m[1]) : null;
}

async function view(server: rpc.Server, method: string): Promise<{ value: unknown; ledger: number } | { error: string }> {
  // A simulation needs a source account but never its key; the treasury's public address will do.
  const source = new Account(REGISTRY.treasury, "0");
  const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(HOSTED_REGISTRY_ID).call(method))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return { error: sim.error };
  const retval = sim.result?.retval;
  if (retval === undefined) throw new Error(`${method} returned nothing`);
  return { value: scValToNative(retval), ledger: sim.latestLedger };
}

interface RawReserves {
  anchor: string;
  held_usdc: bigint;
  owed_usdc: bigint;
  owed_kobo: bigint;
  open_receipts: number;
  covered: boolean;
}

interface RawOracleRate {
  rate: bigint;
  ngn_timestamp: bigint;
  usdc_timestamp: bigint;
}

/** Reads reserves() and oracle_rate() on testnet. Throws if the RPC or reserves() cannot answer. */
export async function checkReserves(server = new rpc.Server(RPC_URL)): Promise<ReservesResult> {
  const [reserves, oracle] = await Promise.all([view(server, "reserves"), view(server, "oracle_rate")]);
  if ("error" in reserves) throw new Error(`reserves() failed: ${reserves.error}`);
  const r = reserves.value as RawReserves;

  let oracleResult: ReservesResult["oracle"];
  if ("error" in oracle) {
    const code = contractErrorCode(oracle.error);
    const reason = code === null ? undefined : ORACLE_REASONS[code];
    // Anything but a known oracle refusal is an RPC fault, not an answer.
    if (reason === undefined) throw new Error(`oracle_rate() failed: ${oracle.error}`);
    oracleResult = { available: false, reason };
  } else {
    const o = oracle.value as RawOracleRate;
    oracleResult = { available: true, rate: units(o.rate, 7), ngnPriceAt: isoSeconds(o.ngn_timestamp), usdcPriceAt: isoSeconds(o.usdc_timestamp) };
  }

  return {
    contractId: HOSTED_REGISTRY_ID,
    anchor: r.anchor,
    heldUsdc: units(r.held_usdc, 7),
    owedUsdc: units(r.owed_usdc, 7),
    owedNgn: units(r.owed_kobo, 2),
    openReceipts: Number(r.open_receipts),
    covered: r.covered,
    oracle: oracleResult,
    latestLedger: reserves.ledger,
    checkedAt: new Date().toISOString(),
  };
}
