// Keeps contract storage alive. Testnet charges rent for every ledger an entry
// is kept, so PayLine's contracts renew entries for about 7 days at a time; an
// entry nobody touches for longer is archived (never lost: it can be restored).
// A registry that sits idle, or whose calls never renew its instance, would
// stop working when that happens. This module finds the entries a contract
// needs, renews those running low and restores any that were archived.
import { Address, Operation, SorobanDataBuilder, TransactionBuilder, rpc, scValToNative, xdr, type Keypair } from "@stellar/stellar-sdk";
import { signForNetwork } from "./fee-bump.js";

/** About 7 days of 5-second ledgers: what PayLine's contracts renew to themselves. */
export const RENEW_TO_LEDGERS = 120_960;
/** Renew once fewer than about 3 days are left, so a missed run or two never lets an entry lapse. */
export const RENEW_BELOW_LEDGERS = 51_840;
/** Keys per renewal transaction, so one transaction stays well inside the footprint limits. */
const KEYS_PER_TX = 20;

export function instanceKey(contractId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
}

export function persistentKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: new Address(contractId).toScAddress(), key, durability: xdr.ContractDataDurability.persistent }),
  );
}

export function codeKey(wasmHash: Buffer): xdr.LedgerKey {
  return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }));
}

/** A `#[contracttype]` enum variant as Soroban encodes it: `[Symbol(name), ...fields]`. */
export function variant(name: string, ...fields: xdr.ScVal[]): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...fields]);
}

export interface ContractInstance {
  readonly wasmHash: Buffer | null;
  /** The instance storage, keyed by each key's XDR (base64). */
  readonly storage: Map<string, xdr.ScVal>;
  readonly liveUntilLedger: number;
}

/** Reads a contract's instance: its code hash and instance storage. Null when it is archived or doesn't exist. */
export async function readInstance(server: rpc.Server, contractId: string): Promise<ContractInstance | null> {
  const { entries } = await server.getLedgerEntries(instanceKey(contractId));
  const entry = entries[0];
  if (!entry || entry.val.type !== "contractData" || entry.val.contractData.val.type !== "scvContractInstance") return null;
  const instance = entry.val.contractData.val.instance;
  const executable = instance.executable;
  const wasmHash = executable.type === "contractExecutableWasm" ? Buffer.from(executable.wasmHash.toXDR()) : null;
  const storage = new Map<string, xdr.ScVal>();
  for (const item of instance.storage ?? []) storage.set(item.key.toXDR("base64"), item.val);
  return { wasmHash, storage, liveUntilLedger: entry.liveUntilLedgerSeq ?? 0 };
}

/** The value stored under a persistent contract data key, or null. */
async function readValue(server: rpc.Server, key: xdr.LedgerKey): Promise<xdr.ScVal | null> {
  const entry = (await server.getLedgerEntries(key)).entries[0];
  return entry && entry.val.type === "contractData" ? entry.val.contractData.val : null;
}

export interface RenewalReport {
  readonly checked: number;
  readonly renewed: number;
  readonly restored: number;
  /** Keys asked for that exist neither live nor in the archive (never written). */
  readonly absent: number;
  readonly transactions: readonly string[];
  /** The fewest ledgers any checked entry had left before this run. */
  readonly lowestLedgersLeft: number | null;
}

export interface RenewOptions {
  readonly server: rpc.Server;
  readonly signer: Keypair;
  readonly networkPassphrase: string;
  readonly keys: readonly xdr.LedgerKey[];
  readonly renewBelow?: number;
  readonly renewTo?: number;
  readonly log?: (message: string) => void;
}

const keyId = (k: xdr.LedgerKey) => k.toXDR("base64");

/**
 * Renews every live key with fewer than `renewBelow` ledgers left to `renewTo`,
 * and restores (then renews) any key that was archived. Keys that were never
 * written are reported as absent and left alone. Each transaction is simulated
 * first, so the fee is the network's own figure; over the plain-fee cap it is
 * sent in a fee bump the signer pays.
 */
export async function renewStorage(o: RenewOptions): Promise<RenewalReport> {
  const renewBelow = o.renewBelow ?? RENEW_BELOW_LEDGERS;
  const renewTo = o.renewTo ?? RENEW_TO_LEDGERS;
  const unique = [...new Map(o.keys.map((k) => [keyId(k), k])).values()];
  const latest = (await o.server.getLatestLedger()).sequence;

  const live = new Map<string, number>();
  for (let i = 0; i < unique.length; i += 100) {
    const { entries } = await o.server.getLedgerEntries(...unique.slice(i, i + 100));
    for (const e of entries) live.set(keyId(e.key), e.liveUntilLedgerSeq ?? 0);
  }

  const low: xdr.LedgerKey[] = [];
  const missing: xdr.LedgerKey[] = [];
  let lowest: number | null = null;
  for (const k of unique) {
    const until = live.get(keyId(k));
    if (until === undefined || until < latest) {
      missing.push(k);
      continue;
    }
    const left = until - latest;
    lowest = lowest === null ? left : Math.min(lowest, left);
    if (left < renewBelow) low.push(k);
  }

  const transactions: string[] = [];
  let restored = 0;
  let absent = 0;
  // Archived keys come back with a restore; a key that was never written can't be restored and is skipped.
  for (const k of missing) {
    const hash = await submit(o, Operation.restoreFootprint({}), [], [k]).catch((error: unknown) => {
      o.log?.(`storage renewal: ${describe(k)} is not in the archive (${error instanceof Error ? error.message : String(error)})`);
      return null;
    });
    if (hash === null) {
      absent++;
      continue;
    }
    transactions.push(hash);
    restored++;
    low.push(k);
  }

  for (let i = 0; i < low.length; i += KEYS_PER_TX) {
    const chunk = low.slice(i, i + KEYS_PER_TX);
    transactions.push(await submit(o, Operation.extendFootprintTtl({ extendTo: renewTo }), chunk, []));
  }
  const renewed = low.length;
  if (renewed || restored) o.log?.(`storage renewal: renewed ${renewed}, restored ${restored} (${transactions.join(", ")})`);
  return { checked: unique.length, renewed, restored, absent, transactions, lowestLedgersLeft: lowest };
}

function describe(k: xdr.LedgerKey): string {
  if (k.type === "contractCode") return "contract code";
  if (k.type !== "contractData") return k.type;
  const d = k.contractData;
  const contract = Address.fromScAddress(d.contract).toString();
  return `${contract.slice(0, 8)}… ${d.key.type === "scvLedgerKeyContractInstance" ? "instance" : JSON.stringify(scValToNative(d.key), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`;
}

/** Simulates, signs, sends and waits for one footprint operation. Returns its hash. */
async function submit(o: RenewOptions, op: xdr.Operation, readOnly: xdr.LedgerKey[], readWrite: xdr.LedgerKey[]): Promise<string> {
  const account = await o.server.getAccount(o.signer.publicKey());
  const data = new SorobanDataBuilder().setReadOnly(readOnly).setReadWrite(readWrite).build();
  const raw = new TransactionBuilder(account, { fee: "1000", networkPassphrase: o.networkPassphrase, sorobanData: data })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const simulation = await o.server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(simulation)) throw new Error(simulation.error);
  if (rpc.Api.isSimulationRestore(simulation)) throw new Error("the simulation asked for a restore first");
  const signed = signForNetwork(raw, simulation, o.signer, o.networkPassphrase);
  const sent = await o.server.sendTransaction(signed);
  if (sent.status === "ERROR") throw new Error(`refused: ${sent.errorResult?.toXDR("base64") ?? "unknown"}`);
  const result = await o.server.pollTransaction(sent.hash, { attempts: 30 });
  if (result.status !== "SUCCESS") throw new Error(`${sent.hash} ended ${result.status}`);
  return sent.hash;
}

const TREE_DEPTH = 16;
const u32 = (n: number) => xdr.ScVal.scvU32(n);

/**
 * Everything a payline_registry needs alive to keep working: its instance and
 * code, the reserves counter, every payee and destination, and the
 * private-receipt tree's size, root, the root's entry and the siblings the next
 * insert reads. Plus the instance and code of the bank-proof contract it calls,
 * when it has one, and of the oracle feeds in its rate guard. Receipts are left alone: each is read and renewed whenever
 * it is used, and an archived one can be restored on demand.
 */
export async function registryStorageKeys(server: rpc.Server, contractId: string): Promise<xdr.LedgerKey[]> {
  const keys: xdr.LedgerKey[] = [instanceKey(contractId)];
  const instance = await readInstance(server, contractId);
  if (!instance) return keys; // archived: renewStorage restores it, and the next run lists the rest
  if (instance.wasmHash) keys.push(codeKey(instance.wasmHash));
  const get = (name: string) => instance.storage.get(variant(name).toXDR("base64"));
  const next = get("NextPayeeId");
  const nextPayee = next ? Number(scValToNative(next)) : 1;
  for (let id = 1; id < nextPayee; id++) {
    keys.push(persistentKey(contractId, variant("Payee", u32(id))), persistentKey(contractId, variant("Destination", u32(id))));
  }
  keys.push(persistentKey(contractId, variant("Owed")), persistentKey(contractId, variant("TreeSize")));

  // The contracts the registry calls: its oracle feeds and, when set, its bank-proof contract.
  // Their own storage renews when they are used; this covers their instance and code.
  const called: string[] = [];
  const config = get("Config");
  if (config) {
    const guard = (scValToNative(config) as { rate_guard?: Record<string, { contract?: string } | number> }).rate_guard ?? {};
    for (const feed of Object.values(guard)) if (typeof feed === "object" && feed?.contract) called.push(feed.contract);
  }
  const proofs = get("BankProof");
  if (proofs) called.push(Address.fromScVal(proofs).toString());
  for (const id of called) {
    keys.push(instanceKey(id));
    const other = await readInstance(server, id);
    if (other?.wasmHash) keys.push(codeKey(other.wasmHash));
  }

  const sizeVal = await readValue(server, persistentKey(contractId, variant("TreeSize")));
  const size = sizeVal ? Number(scValToNative(sizeVal)) : 0;
  if (size > 0) {
    const rootKey = persistentKey(contractId, variant("TreeNode", u32(TREE_DEPTH), u32(0)));
    keys.push(rootKey);
    const root = await readValue(server, rootKey);
    if (root) keys.push(persistentKey(contractId, variant("KnownRoot", root)));
    // The siblings the next insert (at index `size`) reads, where they were written.
    for (let level = 0, i = size; level < TREE_DEPTH; level++, i >>= 1) {
      const sibling = i ^ 1;
      if (sibling < Math.ceil(size / 2 ** level)) keys.push(persistentKey(contractId, variant("TreeNode", u32(level), u32(sibling))));
    }
  }
  return keys;
}
