import { createHash, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Account, Address, Keypair, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { authDigest, entrySignaturePayload, passkeyChallenge, p256PublicKeyFromSpki } from "@payline/stellar/treasury-account";
import { fromB64url, signAuthEntries, toB64url, type PasskeyWalletInfo } from "./passkey";
import { TESTNET_PASSPHRASE } from "./wallet";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const WALLET = contract(1);
const REGISTRY = contract(2);

/** A software passkey standing in for navigator.credentials.get, the way a browser answers. */
function softPasskey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const raw = p256PublicKeyFromSpki(new Uint8Array(publicKey.export({ type: "spki", format: "der" })));
  const authenticatorData = new Uint8Array(37);
  authenticatorData[32] = 0x05; // user present and verified
  const seen: string[] = [];
  const get = vi.fn(async ({ publicKey: request }: { publicKey: { challenge: ArrayBuffer; userVerification: string } }) => {
    expect(request.userVerification).toBe("required");
    const challenge = toB64url(new Uint8Array(request.challenge));
    seen.push(challenge);
    const clientDataJSON = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: "https://app.payline.test" }));
    const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
    const signature = nodeSign("sha256", signed, { key: privateKey, dsaEncoding: "der" });
    const response = { signature: signature.buffer.slice(signature.byteOffset, signature.byteOffset + signature.length), authenticatorData: authenticatorData.buffer, clientDataJSON: clientDataJSON.buffer };
    return Object.assign(Object.create(PublicKeyCredentialStub.prototype), { response });
  });
  return { publicKey, raw, get, seen };
}

/** Stands in for the browser's PublicKeyCredential, which Node lacks. */
function PublicKeyCredentialStub() {}

function install(get: ReturnType<typeof softPasskey>["get"]) {
  vi.stubGlobal("PublicKeyCredential", PublicKeyCredentialStub);
  vi.stubGlobal("window", { location: { hostname: "app.payline.test" }, PublicKeyCredential: PublicKeyCredentialStub });
  vi.stubGlobal("navigator", { credentials: { get } });
}

afterEach(() => vi.unstubAllGlobals());

function invocation(contractId: string, fn: string) {
  const args = new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contractId).toScAddress(), functionName: fn, args: [] });
  return { args, root: new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(args), subInvocations: [] }) };
}

function prepared(expiration: number): { xdr: string; entry: xdr.SorobanAuthorizationEntry } {
  const { args, root } = invocation(REGISTRY, "accept_invite");
  // ADDRESS_V2 credentials, as testnet's RPC (protocol 30) returns them.
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({ address: Address.fromString(WALLET).toScAddress(), nonce: 7n, signatureExpirationLedger: expiration, signature: xdr.ScVal.scvVoid() }),
    ),
    rootInvocation: root,
  });
  const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: TESTNET_PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(args), auth: [entry] }))
    .setTimeout(300)
    .build();
  return { xdr: tx.toXDR(), entry };
}

function walletInfo(raw: Uint8Array, credentialId: Uint8Array): PasskeyWalletInfo {
  return {
    contract_id: WALLET,
    credential_id: toB64url(credentialId),
    public_key: Buffer.from(raw).toString("hex"),
    webauthn_verifier: contract(9),
    rules: { account: WALLET, registry: REGISTRY, usdc: contract(3), admin_rule: 0, payroll_rule: 1, usdc_rule: 2 },
  };
}

function mapField(v: xdr.ScVal, name: string): xdr.ScVal {
  if (v.type !== "scvMap" || !v.map) throw new Error("expected a map");
  const hit = v.map.find((e) => e.key.type === "scvSymbol" && e.key.sym.toString() === name);
  if (!hit) throw new Error(`no ${name}`);
  return hit.val;
}

function bytesOf(v: xdr.ScVal): Buffer {
  if (v.type !== "scvBytes") throw new Error("expected bytes");
  return Buffer.from(v.bytes.value);
}

describe("base64url", () => {
  it("round-trips without padding, as the API expects", () => {
    for (const length of [0, 1, 2, 3, 31, 32, 65]) {
      const bytes = new Uint8Array(length).map((_, i) => (i * 37 + 250) % 256);
      const text = toB64url(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(Buffer.from(fromB64url(text))).toEqual(Buffer.from(bytes));
    }
  });
});

describe("signAuthEntries", () => {
  it("signs the wallet's entry with the passkey, keeping its own expiration", async () => {
    const passkey = softPasskey();
    install(passkey.get);
    const credentialId = new Uint8Array([1, 2, 3, 4]);
    const { xdr: envelope, entry } = prepared(4321);

    const [signedXdr, ...rest] = await signAuthEntries(envelope, TESTNET_PASSPHRASE, walletInfo(passkey.raw, credentialId));
    expect(rest).toEqual([]);
    expect(passkey.get).toHaveBeenCalledOnce();

    const signed = xdr.SorobanAuthorizationEntry.fromXDR(signedXdr ?? "", "base64");
    if (signed.credentials.type !== "sorobanCredentialsAddressV2") throw new Error("expected the V2 form to be kept");
    const credentials = signed.credentials.addressV2;
    expect(credentials.signatureExpirationLedger).toBe(4321);
    expect(credentials.nonce.toString()).toBe("7");

    // The passkey signed base64url(digest) for the payroll rule (id 1): what the wallet checks on chain.
    const digest = authDigest(WALLET, entrySignaturePayload(entry, TESTNET_PASSPHRASE, 4321), [1]);
    expect(passkey.seen).toEqual([passkeyChallenge(digest)]);

    const proofs = credentials.signature;
    const ids = mapField(proofs, "context_rule_ids");
    expect(ids.type === "scvVec" ? ids.vec?.map((v) => (v.type === "scvU32" ? v.u32 : -1)) : null).toEqual([1]);
    const signers = mapField(proofs, "signers");
    if (signers.type !== "scvMap" || signers.map?.length !== 1 || !signers.map[0]) throw new Error("expected one signer");
    const sigData = xdr.ScVal.fromXDR(bytesOf(signers.map[0].val));
    const authenticatorData = bytesOf(mapField(sigData, "authenticator_data"));
    const clientData = bytesOf(mapField(sigData, "client_data"));
    const signature = bytesOf(mapField(sigData, "signature"));
    const message = Buffer.concat([authenticatorData, createHash("sha256").update(clientData).digest()]);
    expect(nodeVerify("sha256", message, { key: passkey.publicKey, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
  });

  it("refuses anything but testnet", async () => {
    const passkey = softPasskey();
    install(passkey.get);
    const { xdr: envelope } = prepared(10);
    await expect(signAuthEntries(envelope, "Public Global Stellar Network ; September 2015", walletInfo(passkey.raw, new Uint8Array([1])))).rejects.toThrow(/testnet/);
    expect(passkey.get).not.toHaveBeenCalled();
  });
});
