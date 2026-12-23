/**
 * Client side of the PayLine treasury smart account
 * (contracts/treasury_account): encodes its signers and settings, works out
 * which rule each call needs, and signs its authorization entries with the
 * owner passkey or an API key.
 *
 * This file runs in the browser as well as in Node, so it imports nothing
 * from Node itself. Every encoding here is checked against the contract's
 * own Rust tests (see `encoding_vectors_match_the_typescript_client`).
 *
 * The account's spending limit is a treasury-level cap: one ceiling on all
 * USDC leaving the treasury in a window of ledgers, whoever signs. It is not
 * a per-employee or monthly payout cap.
 */
import { Buffer } from "buffer";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { authEntryAddress, authEntrySignaturePayload, withAuthSignature } from "./auth-entry.js";
import { signForNetwork } from "./fee-bump.js";
import {
  Address,
  Contract,
  Operation,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Keypair,
} from "@stellar/stellar-sdk";

export * from "./auth-entry.js";

const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
const u32s = (ns: readonly number[]) => xdr.ScVal.scvVec(ns.map((n) => nativeToScVal(n, { type: "u32" })));

/** About one day of Stellar ledgers (5 seconds each). */
export const LEDGERS_PER_DAY = 17_280;

/** What `treasury_config()` returns, with rule IDs. */
export interface TreasuryRules {
  readonly account: string;
  readonly registry: string;
  readonly usdc: string;
  readonly adminRule: number;
  readonly payrollRule: number;
  readonly usdcRule: number;
}

/** A signer the account knows, and how it signs a 32-byte digest. */
export interface TreasurySigner {
  readonly signer: xdr.ScVal;
  sign(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

// ------------------------------------------------------------------ signers

/** `Signer::External(verifier, key_data)`. */
export function externalSigner(verifier: string, keyData: Uint8Array): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("External"), Address.fromString(verifier).toScVal(), bytes(keyData)]);
}

/** Key data for a passkey: the 65-byte public key, then the credential ID. */
export function passkeyKeyData(publicKey: Uint8Array, credentialId: Uint8Array): Uint8Array {
  if (publicKey.length !== 65 || publicKey[0] !== 0x04) {
    throw new Error("a passkey public key is 65 bytes starting with 0x04");
  }
  return Buffer.concat([Buffer.from(publicKey), Buffer.from(credentialId)]);
}

/** An API key: a server-held Ed25519 key, checked by the Ed25519 verifier. */
export function apiKeySigner(ed25519Verifier: string, key: Keypair): TreasurySigner {
  return {
    signer: externalSigner(ed25519Verifier, key.rawPublicKey()),
    sign: (digest) => key.sign(Buffer.from(digest)),
  };
}

/**
 * FIPS 204 context for every PayLine treasury ML-DSA signature; must match
 * `CONTEXT` in contracts/payline_ml_dsa_verifier.
 */
export const ML_DSA_CONTEXT = new TextEncoder().encode("payline treasury v1");
export const ML_DSA_65_PUBLIC_KEY_LEN = 1952;
export const ML_DSA_65_SIGNATURE_LEN = 3309;

/** Key data for an ML-DSA-65 signer: SHA-256 of the public key (the account stores at most 256 bytes per key). */
export function mlDsaKeyData(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== ML_DSA_65_PUBLIC_KEY_LEN) throw new Error("an ML-DSA-65 public key is 1,952 bytes");
  return sha256(publicKey);
}

/** A new ML-DSA-65 key pair, from a 32-byte seed when given (keep the seed secret: it is the key). */
export function mlDsaKeygen(seed?: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
  return ml_dsa65.keygen(seed);
}

/**
 * A post-quantum signer (ML-DSA-65, Protocol 30) on payline_ml_dsa_verifier.
 * Each signature carries the public key, which the verifier checks against
 * the 32-byte commitment the account stores.
 */
export function mlDsaSigner(mlDsaVerifier: string, keys: { publicKey: Uint8Array; secretKey: Uint8Array }): TreasurySigner {
  const keyData = mlDsaKeyData(keys.publicKey);
  return {
    signer: externalSigner(mlDsaVerifier, keyData),
    sign: (digest) => {
      const signature = ml_dsa65.sign(digest, keys.secretKey, { context: ML_DSA_CONTEXT });
      const out = new Uint8Array(ML_DSA_65_PUBLIC_KEY_LEN + signature.length);
      out.set(keys.publicKey, 0);
      out.set(signature, ML_DSA_65_PUBLIC_KEY_LEN);
      return out;
    },
  };
}

// ----------------------------------------------------------------- settings

/** `SpendingLimitAccountParams`: USDC stroops (7 decimals) per window. */
export function limitParams(spendingLimit: bigint, periodLedgers: number): xdr.ScVal {
  if (spendingLimit <= 0n) throw new Error("the spending limit must be above zero");
  if (!Number.isInteger(periodLedgers) || periodLedgers <= 0) throw new Error("the window must be at least one ledger");
  return xdr.ScVal.scvMap([
    entry("period_ledgers", nativeToScVal(periodLedgers, { type: "u32" })),
    entry("spending_limit", nativeToScVal(spendingLimit, { type: "i128" })),
  ]);
}

/** Constructor arguments for a new treasury account, in order. */
export function treasuryConstructorArgs(a: {
  owner: xdr.ScVal;
  registry: string;
  usdc: string;
  thresholdPolicy: string;
  spendingPolicy: string;
  spendingLimit: bigint;
  periodLedgers: number;
}): xdr.ScVal[] {
  const addr = (s: string) => Address.fromString(s).toScVal();
  return [
    a.owner,
    addr(a.registry),
    addr(a.usdc),
    addr(a.thresholdPolicy),
    addr(a.spendingPolicy),
    limitParams(a.spendingLimit, a.periodLedgers),
  ];
}

/** Turns `treasury_config()`'s decoded result into rule IDs. */
export function parseTreasuryConfig(account: string, value: xdr.ScVal): TreasuryRules {
  const raw = scValToNative(value) as Record<string, unknown>;
  const str = (k: string) => {
    const v = raw[k];
    if (typeof v !== "string") throw new Error(`treasury_config.${k} is missing`);
    return v;
  };
  const num = (k: string) => {
    const v = raw[k];
    if (typeof v !== "number") throw new Error(`treasury_config.${k} is missing`);
    return v;
  };
  return {
    account,
    registry: str("registry"),
    usdc: str("usdc"),
    adminRule: num("admin_rule"),
    payrollRule: num("payroll_rule"),
    usdcRule: num("usdc_rule"),
  };
}

// ------------------------------------------------------------ authorization

/** SHA-256 of `AuthDigestPreimage`: what every external signer signs. */
export function authDigest(account: string, signaturePayload: Uint8Array, ruleIds: readonly number[]): Uint8Array {
  const preimage = xdr.ScVal.scvMap([
    entry("account", Address.fromString(account).toScVal()),
    entry("context_rule_ids", u32s(ruleIds)),
    entry("signature_payload", bytes(signaturePayload)),
  ]);
  return new Uint8Array(hash(preimage.toXDR()));
}

/**
 * `AuthPayload` with one signer. One signer is all the PayLine treasury
 * needs: the owner passkey alone, or one API key alone.
 */
export function authPayload(signer: xdr.ScVal, signature: Uint8Array, ruleIds: readonly number[]): xdr.ScVal {
  return xdr.ScVal.scvMap([
    entry("context_rule_ids", u32s(ruleIds)),
    entry("signers", xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signer, val: bytes(signature) })])),
  ]);
}

/**
 * The rule for each call in an authorization tree, in the order the host
 * hands them to `__check_auth`: the call itself, then each call inside it.
 * Calls on the account use the admin rule, on the registry the payroll rule
 * and on USDC the capped USDC rule. Anything else has no rule and is refused
 * here, before anything is signed.
 */
export function ruleIdsFor(invocation: xdr.SorobanAuthorizedInvocation, rules: TreasuryRules): number[] {
  const ids: number[] = [];
  const walk = (node: xdr.SorobanAuthorizedInvocation) => {
    const fn = node.function;
    if (fn.type !== "sorobanAuthorizedFunctionTypeContractFn") {
      throw new Error("the treasury account has no rule for creating contracts");
    }
    const contract = Address.fromScAddress(fn.contractFn.contractAddress).toString();
    if (contract === rules.account) ids.push(rules.adminRule);
    else if (contract === rules.registry) ids.push(rules.payrollRule);
    else if (contract === rules.usdc) ids.push(rules.usdcRule);
    else throw new Error(`the treasury account has no rule for calls on ${contract}`);
    for (const child of node.subInvocations) walk(child);
  };
  walk(invocation);
  return ids;
}

/** The 32 bytes the host passes to `__check_auth` for this entry (either credentials form). */
export function entrySignaturePayload(
  authEntry: xdr.SorobanAuthorizationEntry,
  networkPassphrase: string,
  validUntilLedger: number,
): Uint8Array {
  return authEntrySignaturePayload(authEntry, networkPassphrase, validUntilLedger);
}

/**
 * Signs an authorization entry for the treasury account, keeping its
 * credentials form (V1, or protocol 30's V2). Entries for any other address,
 * and source-account entries, come back unchanged.
 */
export async function signTreasuryEntry(
  authEntry: xdr.SorobanAuthorizationEntry,
  opts: {
    networkPassphrase: string;
    validUntilLedger: number;
    rules: TreasuryRules;
    signer: TreasurySigner;
  },
): Promise<xdr.SorobanAuthorizationEntry> {
  if (authEntryAddress(authEntry) !== opts.rules.account) return authEntry;

  const ids = ruleIdsFor(authEntry.rootInvocation, opts.rules);
  const payload = authEntrySignaturePayload(authEntry, opts.networkPassphrase, opts.validUntilLedger);
  const digest = authDigest(opts.rules.account, payload, ids);
  const signature = await opts.signer.sign(digest);
  return withAuthSignature(authEntry, {
    signatureExpirationLedger: opts.validUntilLedger,
    signature: authPayload(opts.signer.signer, signature, ids),
  });
}

// ----------------------------------------------------------------- passkeys

/** The WebAuthn challenge for a digest: unpadded base64url. */
export function passkeyChallenge(digest: Uint8Array): string {
  // Plain base64 then made URL-safe: the browser's Buffer polyfill has no "base64url".
  return Buffer.from(digest).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** XDR of `WebAuthnSigData`, the passkey verifier's `sig_data`. */
export function webAuthnSigData(a: {
  signature: Uint8Array;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
}): Uint8Array {
  if (a.signature.length !== 64) throw new Error("a passkey signature is 64 bytes (r and s)");
  return new Uint8Array(
    xdr.ScVal.scvMap([
      entry("authenticator_data", bytes(a.authenticatorData)),
      entry("client_data", bytes(a.clientDataJSON)),
      entry("signature", bytes(a.signature)),
    ]).toXDR(),
  );
}

/** What a passkey returns for one sign-in request (`navigator.credentials.get`). */
export interface PasskeyAssertion {
  /** The DER signature, as the browser returns it. */
  readonly signature: Uint8Array;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJSON: Uint8Array;
}

/**
 * The owner passkey as a treasury signer. `getAssertion` asks the passkey to
 * sign the given challenge; in a browser that is `navigator.credentials.get`
 * with the challenge as its bytes and user verification required.
 */
export function passkeySigner(
  webauthnVerifier: string,
  keyData: Uint8Array,
  getAssertion: (challenge: Uint8Array) => Promise<PasskeyAssertion>,
): TreasurySigner {
  return {
    signer: externalSigner(webauthnVerifier, keyData),
    sign: async (digest) => {
      // The verifier compares clientDataJSON's challenge with base64url(digest),
      // which is what a browser writes when given the digest's own bytes.
      const a = await getAssertion(digest);
      return webAuthnSigData({
        signature: derToCompactLowS(a.signature),
        authenticatorData: a.authenticatorData,
        clientDataJSON: a.clientDataJSON,
      });
    },
  };
}

const P256_N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/**
 * Browsers return passkey signatures as DER. The contract wants r and s as
 * 32 bytes each, with s in its low form (Soroban rejects the high form).
 */
export function derToCompactLowS(der: Uint8Array): Uint8Array {
  const fail = (): never => {
    throw new Error("not a DER-encoded ECDSA signature");
  };
  let i = 0;
  if (der[i++] !== 0x30) fail();
  const length = der[i++] ?? fail();
  if (length & 0x80) i += length & 0x7f; // long form; P-256 signatures never need it
  const int = (): bigint => {
    if (der[i++] !== 0x02) fail();
    const n = der[i++] ?? fail();
    const v = der.subarray(i, i + n);
    if (v.length !== n) fail();
    i += n;
    return BigInt(`0x${Buffer.from(v).toString("hex") || "0"}`);
  };
  const r = int();
  let s = int();
  if (r <= 0n || r >= P256_N || s <= 0n || s >= P256_N) fail();
  if (s > P256_N / 2n) s = P256_N - s;
  const out = Buffer.alloc(64);
  out.write(r.toString(16).padStart(64, "0"), 0, "hex");
  out.write(s.toString(16).padStart(64, "0"), 32, "hex");
  return new Uint8Array(out);
}

/**
 * The 65-byte public key inside a P-256 SubjectPublicKeyInfo, which is what
 * `AuthenticatorAttestationResponse.getPublicKey()` returns.
 */
export function p256PublicKeyFromSpki(spki: Uint8Array): Uint8Array {
  const key = spki.subarray(spki.length - 65);
  if (spki.length !== 91 || key[0] !== 0x04) {
    throw new Error("expected a P-256 (ES256) public key");
  }
  return new Uint8Array(key);
}

// ------------------------------------------------------------------ sending

export interface SentTreasuryTx {
  readonly hash: string;
  readonly returnValue: xdr.ScVal | undefined;
}

interface Network {
  readonly server: rpc.Server;
  readonly networkPassphrase: string;
  /** Pays the network fee and signs the transaction. */
  readonly feePayer: Keypair;
}

async function buildTx(n: Network, operation: xdr.Operation) {
  return new TransactionBuilder(await n.server.getAccount(n.feePayer.publicKey()), {
    fee: "1000000",
    networkPassphrase: n.networkPassphrase,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();
}

async function simulate(n: Network, operation: xdr.Operation) {
  const raw = await buildTx(n, operation);
  const simulation = await n.server.simulateTransaction(raw);
  if (rpc.Api.isSimulationError(simulation)) {
    // A refusal inside the account's __check_auth reaches the caller only as Error(Auth, InvalidAction);
    // the account's own error code is in the diagnostic events, so name it.
    const codes = contractErrorCodes(simulation.events ?? []);
    throw new Error(codes.length ? `${simulation.error} [contract errors: ${codes.map((c) => `Error(Contract, #${c})`).join(", ")}]` : simulation.error);
  }
  return { raw, simulation };
}

/** Contract error codes (Error(Contract, #n)) found in diagnostic events, in order, without repeats. */
export function contractErrorCodes(events: readonly xdr.DiagnosticEvent[]): number[] {
  const found: number[] = [];
  const visit = (v: xdr.ScVal | null | undefined): void => {
    if (!v) return;
    if (v.type === "scvError") {
      if (v.error.type === "sceContract" && !found.includes(v.error.contractCode)) found.push(v.error.contractCode);
    } else if (v.type === "scvVec") {
      for (const x of v.vec ?? []) visit(x);
    } else if (v.type === "scvMap") {
      for (const entry of v.map ?? []) {
        visit(entry.key);
        visit(entry.val);
      }
    }
  };
  for (const d of events) {
    const body = d.event.body.v0;
    for (const t of body.topics) visit(t);
    visit(body.data);
  }
  return found;
}

/** The simulated network fee is above what the caller will pay. Nothing was sent. */
export class FeeAboveLimit extends Error {
  override readonly name = "FeeAboveLimit";
  constructor(
    readonly feeStroops: bigint,
    readonly limitStroops: bigint,
  ) {
    super(`the network fee ${feeStroops} stroops is above the limit of ${limitStroops}; nothing was sent`);
  }
}

async function submit(n: Network, operation: xdr.Operation, maxFeeStroops?: bigint): Promise<SentTreasuryTx> {
  const { raw, simulation } = await simulate(n, operation);
  const fee = BigInt(simulation.minResourceFee) + BigInt(raw.fee);
  if (maxFeeStroops !== undefined && fee > maxFeeStroops) throw new FeeAboveLimit(fee, maxFeeStroops);
  // Above a plain transaction's fee cap it goes out in a fee bump the fee payer pays.
  const tx = signForNetwork(raw, simulation, n.feePayer, n.networkPassphrase);
  const sent = await n.server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`the network refused the transaction ${sent.hash}`);
  const final = await n.server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1_000 });
  if (final.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`transaction ${sent.hash} ended as ${final.status}`);
  }
  return { hash: sent.hash, returnValue: final.returnValue };
}

/** Simulates a read-only call and returns its raw result. Nothing is sent. */
export async function readContract(
  n: Network,
  contractId: string,
  method: string,
  ...args: xdr.ScVal[]
): Promise<xdr.ScVal> {
  const { simulation } = await simulate(n, new Contract(contractId).call(method, ...args));
  const value = simulation.result?.retval;
  if (!value) throw new Error(`${method} returned nothing`);
  return value;
}

/**
 * Deploys one employer's treasury account from code already on chain (see
 * `pnpm deploy:treasury-kit`). Returns the new account's contract ID.
 */
export async function deployTreasuryAccount(
  n: Network & { accountWasmHash: string; constructorArgs: xdr.ScVal[]; /** Refuse before sending above this fee. */ maxFeeStroops?: bigint },
): Promise<{ contractId: string; hash: string }> {
  const salt = new Uint8Array(32);
  globalThis.crypto.getRandomValues(salt);
  const created = await submit(
    n,
    Operation.createCustomContract({
      address: Address.fromString(n.feePayer.publicKey()),
      wasmHash: Buffer.from(n.accountWasmHash, "hex"),
      salt: Buffer.from(salt),
      constructorArgs: n.constructorArgs,
    }),
    n.maxFeeStroops,
  );
  if (!created.returnValue) throw new Error("contract creation returned no address");
  return { contractId: Address.fromScVal(created.returnValue).toString(), hash: created.hash };
}

/**
 * Sends one contract call that needs the treasury account's authorization.
 * `feePayer` pays the network fee and signs the transaction; `signer` signs
 * for the treasury. The call is simulated twice: once to learn what needs
 * signing, then again with the signature so the fee covers the account's
 * own checks.
 */
export async function sendWithTreasuryAuth(
  a: Network & {
    operation: xdr.Operation;
    rules: TreasuryRules;
    signer: TreasurySigner;
    /** How many ledgers the signature stays valid (default 60, about 5 minutes). */
    validForLedgers?: number;
  },
): Promise<SentTreasuryTx> {
  const body = a.operation.body;
  if (body.type !== "invokeHostFunction") throw new Error("expected a contract call");
  const hostFunction = body.invokeHostFunctionOp.hostFunction;

  const { simulation: first } = await simulate(a, a.operation);
  const latest = await a.server.getLatestLedger();
  const validUntilLedger = latest.sequence + (a.validForLedgers ?? 60);
  const auth = await Promise.all(
    (first.result?.auth ?? []).map((e) =>
      signTreasuryEntry(e, { networkPassphrase: a.networkPassphrase, validUntilLedger, rules: a.rules, signer: a.signer }),
    ),
  );
  return submit(a, Operation.invokeHostFunction({ func: hostFunction, auth }));
}
