import { createHash, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Address, Keypair, Networks, StrKey, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import {
  addressAuth,
  apiKeySigner,
  authDigest,
  authEntryAddress,
  authEntrySignaturePayload,
  authPayload,
  contractErrorCodes,
  derToCompactLowS,
  entrySignaturePayload,
  externalSigner,
  limitParams,
  p256PublicKeyFromSpki,
  passkeyChallenge,
  passkeyKeyData,
  passkeySigner,
  ruleIdsFor,
  signTreasuryEntry,
  webAuthnSigData,
  withAuthSignature,
  type TreasuryRules,
} from "../src/treasury-account.js";

const hex = (b: Uint8Array | Buffer) => Buffer.from(b).toString("hex");
const contract = (byte: number) => StrKey.encodeContract(Buffer.alloc(32, byte));

// Same inputs as `encoding_vectors_match_the_typescript_client` in
// contracts/treasury_account/account/src/test.rs, which asserts the same hex.
describe("encodings match the contract", () => {
  const account = StrKey.encodeContract(Buffer.from(Array.from({ length: 32 }, (_, i) => i)));
  const verifier = contract(0xab);
  const signer = externalSigner(verifier, new Uint8Array([5, 6, 7]));

  it("auth digest", () => {
    expect(hex(authDigest(account, new Uint8Array(32).fill(1), [1, 2, 2]))).toBe("041b3502a572bd0c5346f26e4cf2e64120f105751c04b4e25f42f8169538c4a0");
  });

  it("external signer", () => {
    expect(signer.toXDR("hex")).toBe("0000001000000001000000030000000f0000000845787465726e616c0000001200000001abababababababababababababababababababababababababababababababab0000000d0000000305060700");
  });

  it("passkey signature data", () => {
    const data = webAuthnSigData({
      signature: new Uint8Array(64).fill(3),
      authenticatorData: new Uint8Array(37).fill(4),
      clientDataJSON: Buffer.from("{}"),
    });
    expect(hex(data)).toBe("0000001100000001000000030000000f0000001261757468656e74696361746f725f6461746100000000000d00000025040404040404040404040404040404040404040404040404040404040404040404040404040000000000000f0000000b636c69656e745f64617461000000000d000000027b7d00000000000f000000097369676e61747572650000000000000d0000004003030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303");
  });

  it("spending limit settings", () => {
    expect(limitParams(1_000_000_000n, 17_280).toXDR("hex")).toBe("0000001100000001000000020000000f0000000e706572696f645f6c656467657273000000000003000043800000000f0000000e7370656e64696e675f6c696d697400000000000a0000000000000000000000003b9aca00");
  });

  it("auth payload", () => {
    expect(authPayload(signer, new Uint8Array(4).fill(9), [1, 2]).toXDR("hex")).toBe("0000001100000001000000020000000f00000010636f6e746578745f72756c655f696473000000100000000100000002000000030000000100000003000000020000000f000000077369676e657273000000001100000001000000010000001000000001000000030000000f0000000845787465726e616c0000001200000001abababababababababababababababababababababababababababababababab0000000d00000003050607000000000d0000000409090909");
  });
});

describe("limitParams", () => {
  it("refuses a zero limit or window", () => {
    expect(() => limitParams(0n, 10)).toThrow();
    expect(() => limitParams(10n, 0)).toThrow();
  });
});

describe("passkey helpers", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });

  it("pulls the 65-byte key out of the SPKI the browser returns", () => {
    const spki = publicKey.export({ type: "spki", format: "der" });
    const raw = p256PublicKeyFromSpki(new Uint8Array(spki));
    expect(raw).toHaveLength(65);
    expect(raw[0]).toBe(4);
    const jwk = publicKey.export({ format: "jwk" });
    expect(Buffer.from(raw.subarray(1, 33)).toString("base64url")).toBe(jwk.x);
    expect(() => p256PublicKeyFromSpki(new Uint8Array(spki).subarray(1))).toThrow();
  });

  it("turns DER signatures into r||s with a low s, still valid", () => {
    const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
    let sawHigh = false;
    for (let k = 0; k < 40; k++) {
      const message = Buffer.from(`message ${k}`);
      const der = nodeSign("sha256", message, { key: privateKey, dsaEncoding: "der" });
      const compact = derToCompactLowS(new Uint8Array(der));
      expect(compact).toHaveLength(64);
      const s = BigInt(`0x${hex(compact.subarray(32))}`);
      expect(s <= n / 2n).toBe(true);
      const original = nodeSign("sha256", message, { key: privateKey, dsaEncoding: "ieee-p1363" });
      if (BigInt(`0x${hex(original.subarray(32))}`) > n / 2n) sawHigh = true;
      expect(nodeVerify("sha256", message, { key: publicKey, dsaEncoding: "ieee-p1363" }, compact)).toBe(true);
    }
    // P-256 signatures have a high s about half the time.
    expect(sawHigh).toBe(true);
    expect(() => derToCompactLowS(new Uint8Array([1, 2, 3]))).toThrow();
  });

  it("builds key data and the challenge", () => {
    const key = new Uint8Array(65).fill(1);
    key[0] = 4;
    expect(passkeyKeyData(key, new Uint8Array([9, 9]))).toHaveLength(67);
    expect(() => passkeyKeyData(new Uint8Array(64), new Uint8Array())).toThrow();
    expect(passkeyChallenge(new Uint8Array(32).fill(255))).toBe("_".repeat(42) + "8");
  });

  it("turns a passkey assertion into the verifier's signature data", async () => {
    const digest = new Uint8Array(32).fill(7);
    const authenticatorData = new Uint8Array(37).fill(3);
    let clientDataJSON = new Uint8Array();
    const signer = passkeySigner(contract(4), new Uint8Array(65).fill(4), async (challenge) => {
      clientDataJSON = new TextEncoder().encode(
        JSON.stringify({ type: "webauthn.get", challenge: Buffer.from(challenge).toString("base64url") }),
      );
      const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
      return { signature: nodeSign("sha256", signed, { key: privateKey, dsaEncoding: "der" }), authenticatorData, clientDataJSON };
    });
    const sigData = await signer.sign(digest);
    expect(JSON.parse(new TextDecoder().decode(clientDataJSON)).challenge).toBe(passkeyChallenge(digest));

    const decoded = xdr.ScVal.fromXDR(sigData);
    const signature = field(mapOf(decoded), "signature");
    if (signature.type !== "scvBytes") throw new Error("expected signature bytes");
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    expect(nodeVerify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature.bytes.value)).toBe(true);
  });
});

// ------------------------------------------------------------ signing flow

const rules: TreasuryRules = {
  account: contract(1),
  registry: contract(2),
  usdc: contract(3),
  adminRule: 0,
  payrollRule: 1,
  usdcRule: 2,
};

function call(contractId: string, fn: string, children: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contractId).toScAddress(),
        functionName: fn,
        args: [],
      }),
    ),
    subInvocations: children,
  });
}

/** An unsigned entry; `v2` is protocol 30's ADDRESS_V2 form, which testnet's RPC returns from simulation. */
function entryFor(address: string, root: xdr.SorobanAuthorizedInvocation, version: "v1" | "v2" = "v1") {
  const credentials = new xdr.SorobanAddressCredentials({
    address: Address.fromString(address).toScAddress(),
    nonce: 42n,
    signatureExpirationLedger: 0,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      version === "v1"
        ? xdr.SorobanCredentials.sorobanCredentialsAddress(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
    rootInvocation: root,
  });
}

function mapOf(v: xdr.ScVal): xdr.ScMapEntry[] {
  if (v.type !== "scvMap" || !v.map) throw new Error("expected a map");
  return v.map;
}

function field(entries: xdr.ScMapEntry[], name: string): xdr.ScVal {
  const hit = entries.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === name);
  if (!hit) throw new Error(`no ${name} in the map`);
  return hit.val;
}

describe("address credentials, V1 and V2", () => {
  const tree = call(rules.account, "set_treasury_limit");

  it("binds the address into the V2 signature payload, and not into V1's", () => {
    const v1 = authEntrySignaturePayload(entryFor(rules.account, tree, "v1"), Networks.TESTNET, 900);
    const v2 = authEntrySignaturePayload(entryFor(rules.account, tree, "v2"), Networks.TESTNET, 900);
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
      new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        nonce: 42n,
        signatureExpirationLedger: 900,
        address: Address.fromString(rules.account).toScAddress(),
        invocation: tree,
      }),
    );
    expect(hex(v2)).toBe(hex(hash(Buffer.from(preimage.toXDR()))));
    expect(hex(v1)).not.toBe(hex(v2));
    // The same call for another address signs something else.
    expect(hex(authEntrySignaturePayload(entryFor(contract(8), tree, "v2"), Networks.TESTNET, 900))).not.toBe(hex(v2));
  });

  it("reads the address of either form, and none for source-account credentials", () => {
    expect(authEntryAddress(entryFor(rules.account, tree, "v1"))).toBe(rules.account);
    expect(authEntryAddress(entryFor(rules.account, tree, "v2"))).toBe(rules.account);
    const source = new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: tree });
    expect(authEntryAddress(source)).toBeNull();
    expect(() => authEntrySignaturePayload(source, Networks.TESTNET, 1)).toThrow(/address credentials/);
  });

  it("keeps the form when it sets a signature", () => {
    const signed = withAuthSignature(entryFor(rules.account, tree, "v2"), { signatureExpirationLedger: 77, signature: xdr.ScVal.scvU32(1) });
    expect(signed.credentials.type).toBe("sorobanCredentialsAddressV2");
    expect(addressAuth(signed)?.credentials.signatureExpirationLedger).toBe(77);
    expect(withAuthSignature(entryFor(rules.account, tree, "v1"), {}).credentials.type).toBe("sorobanCredentialsAddress");
  });
});

describe("ruleIdsFor", () => {
  it("gives run_payroll the payroll rule and each transfer the USDC rule, in order", () => {
    const tree = call(rules.registry, "run_payroll", [call(rules.usdc, "transfer"), call(rules.usdc, "transfer")]);
    expect(ruleIdsFor(tree, rules)).toEqual([1, 2, 2]);
    expect(ruleIdsFor(call(rules.account, "set_treasury_limit"), rules)).toEqual([0]);
  });

  it("refuses a call the account has no rule for", () => {
    expect(() => ruleIdsFor(call(contract(9), "anything"), rules)).toThrow(/no rule/);
  });
});

describe("signTreasuryEntry", () => {
  const api = Keypair.random();
  const verifier = contract(7);
  const tree = call(rules.registry, "run_payroll", [call(rules.usdc, "transfer")]);

  it("signs the digest the account will rebuild", async () => {
    const signed = await signTreasuryEntry(entryFor(rules.account, tree), {
      networkPassphrase: Networks.TESTNET,
      validUntilLedger: 5000,
      rules,
      signer: apiKeySigner(verifier, api),
    });
    if (signed.credentials.type !== "sorobanCredentialsAddress") throw new Error("expected address credentials");
    const credentials = signed.credentials.address;
    expect(credentials.signatureExpirationLedger).toBe(5000);

    const payload = entrySignaturePayload(signed, Networks.TESTNET, 5000);
    // The payload is the standard Soroban authorization hash.
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        nonce: 42n,
        signatureExpirationLedger: 5000,
        invocation: tree,
      }),
    );
    expect(hex(payload)).toBe(hex(hash(preimage.toXDR())));

    const digest = authDigest(rules.account, payload, [1, 2]);
    const sig = mapOf(credentials.signature);
    const ids = field(sig, "context_rule_ids");
    if (ids.type !== "scvVec") throw new Error("expected a vec of rule ids");
    expect((ids.vec ?? []).map((v) => (v.type === "scvU32" ? v.u32 : -1))).toEqual([1, 2]);
    const signers = mapOf(field(sig, "signers"));
    const [only, ...rest] = signers;
    if (!only) throw new Error("expected one signer");
    expect(rest).toHaveLength(0);
    expect(only.key.toXDR("hex")).toBe(externalSigner(verifier, api.rawPublicKey()).toXDR("hex"));
    const value = only.val;
    if (value.type !== "scvBytes") throw new Error("expected signature bytes");
    expect(api.verify(Buffer.from(digest), Buffer.from(value.bytes.value))).toBe(true);
  });

  it("signs a V2 entry (what testnet's RPC returns) over the V2 payload, and keeps it V2", async () => {
    const signed = await signTreasuryEntry(entryFor(rules.account, tree, "v2"), {
      networkPassphrase: Networks.TESTNET,
      validUntilLedger: 5000,
      rules,
      signer: apiKeySigner(verifier, api),
    });
    expect(signed.credentials.type).toBe("sorobanCredentialsAddressV2");
    const credentials = addressAuth(signed)?.credentials;
    if (!credentials) throw new Error("expected address credentials");
    expect(credentials.signatureExpirationLedger).toBe(5000);
    const digest = authDigest(rules.account, authEntrySignaturePayload(signed, Networks.TESTNET, 5000), [1, 2]);
    const only = mapOf(field(mapOf(credentials.signature), "signers"))[0];
    if (only?.val.type !== "scvBytes") throw new Error("expected signature bytes");
    expect(api.verify(Buffer.from(digest), Buffer.from(only.val.bytes.value))).toBe(true);
  });

  it("leaves other addresses' entries alone", async () => {
    const other = Keypair.random().publicKey();
    const original = entryFor(other, tree);
    const out = await signTreasuryEntry(original, {
      networkPassphrase: Networks.TESTNET,
      validUntilLedger: 5000,
      rules,
      signer: apiKeySigner(verifier, api),
    });
    expect(out.toXDR("hex")).toBe(original.toXDR("hex"));
  });

  it("never signs a tree that reaches a contract without a rule", async () => {
    const bad = call(rules.registry, "run_payroll", [call(contract(9), "transfer")]);
    await expect(
      signTreasuryEntry(entryFor(rules.account, bad), {
        networkPassphrase: Networks.TESTNET,
        validUntilLedger: 5000,
        rules,
        signer: { signer: nativeToScVal(1), sign: () => { throw new Error("must not sign"); } },
      }),
    ).rejects.toThrow(/no rule/);
  });
});

describe("contractErrorCodes", () => {
  // Only the fields the helper reads; the ScVals are real.
  const event = (topics: xdr.ScVal[], data: xdr.ScVal) => ({ event: { body: { v0: { topics, data } } } }) as unknown as xdr.DiagnosticEvent;
  const contractError = (code: number) => xdr.ScVal.scvError(xdr.ScError.sceContract(code));

  it("finds the account's own code behind Error(Auth, InvalidAction), once each, in order", () => {
    const events = [
      event([xdr.ScVal.scvSymbol("error"), contractError(4105)], xdr.ScVal.scvVec([xdr.ScVal.scvString("refused"), contractError(4105)])),
      event([xdr.ScVal.scvSymbol("log")], xdr.ScVal.scvVec([contractError(7)])),
    ];
    expect(contractErrorCodes(events)).toEqual([4105, 7]);
  });

  it("ignores errors that are not a contract's", () => {
    expect(contractErrorCodes([event([xdr.ScVal.scvSymbol("error")], xdr.ScVal.scvU32(1))])).toEqual([]);
    expect(contractErrorCodes([])).toEqual([]);
  });
});

describe("ML-DSA-65 (post-quantum) treasury signer", () => {
  it("commits to the public key and sends it with a FIPS 204 signature under PayLine's context", async () => {
    const { ml_dsa65 } = await import("@noble/post-quantum/ml-dsa.js");
    const { sha256 } = await import("@noble/hashes/sha2.js");
    const { externalSigner, mlDsaKeygen, mlDsaSigner, mlDsaKeyData, ML_DSA_CONTEXT, ML_DSA_65_PUBLIC_KEY_LEN, ML_DSA_65_SIGNATURE_LEN } = await import("../src/treasury-account.js");
    const keys = mlDsaKeygen(new Uint8Array(32).fill(7));
    expect(keys.publicKey.length).toBe(ML_DSA_65_PUBLIC_KEY_LEN);
    expect(mlDsaKeyData(keys.publicKey)).toEqual(sha256(keys.publicKey));

    const verifier = "CBNM2GO7XL2QZQUQRPIXTKCWBGCJO2O7G45O4EGGU76Q2TFDXFN5HUDP";
    const signer = mlDsaSigner(verifier, keys);
    const digest = new Uint8Array(32).fill(9);
    const sigData = await signer.sign(digest);
    expect(sigData.length).toBe(ML_DSA_65_PUBLIC_KEY_LEN + ML_DSA_65_SIGNATURE_LEN);
    expect(sigData.slice(0, ML_DSA_65_PUBLIC_KEY_LEN)).toEqual(keys.publicKey);
    const signature = sigData.slice(ML_DSA_65_PUBLIC_KEY_LEN);
    expect(ml_dsa65.verify(signature, digest, keys.publicKey, { context: ML_DSA_CONTEXT })).toBe(true);
    // Bound to PayLine's context: the same bytes don't verify as a plain signature.
    expect(ml_dsa65.verify(signature, digest, keys.publicKey)).toBe(false);
    // The account stores only the 32-byte commitment (its limit is 256 bytes).
    expect(signer.signer.toXDR("base64")).toBe(externalSigner(verifier, sha256(keys.publicKey)).toXDR("base64"));
  });
});
