// Moves points between snarkjs's JSON and the Soroban host's byte encoding.
// G1: be(x) || be(y), 64 bytes. G2: be(x.c1) || be(x.c0) || be(y.c1) || be(y.c0), 128 bytes.
// snarkjs writes an Fp2 element as [c0, c1], so the halves swap.

export interface SnarkjsProof {
  readonly pi_a: readonly string[];
  readonly pi_b: readonly (readonly string[])[];
  readonly pi_c: readonly string[];
}

export interface SnarkjsVerificationKey {
  readonly nPublic: number;
  readonly vk_alpha_1: readonly string[];
  readonly vk_beta_2: readonly (readonly string[])[];
  readonly vk_gamma_2: readonly (readonly string[])[];
  readonly vk_delta_2: readonly (readonly string[])[];
  readonly IC: readonly (readonly string[])[];
}

/** A proof in the contract's `ReceiptProof` layout. */
export interface ContractProof {
  readonly a: Buffer;
  readonly b: Buffer;
  readonly c: Buffer;
}

const be32 = (v: string | undefined) => {
  if (v === undefined) throw new Error("missing coordinate");
  const n = BigInt(v);
  if (n < 0n || n >= 2n ** 256n) throw new Error("coordinate out of range");
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
};

export function g1Bytes(p: readonly string[]): Buffer {
  if (p[2] !== undefined && p[2] !== "1") throw new Error("G1 point is not affine");
  return Buffer.concat([be32(p[0]), be32(p[1])]);
}

export function g2Bytes(p: readonly (readonly string[])[]): Buffer {
  const [x, y, z] = p;
  if (!x || !y) throw new Error("G2 point is missing a coordinate");
  if (z && (z[0] !== "1" || z[1] !== "0")) throw new Error("G2 point is not affine");
  return Buffer.concat([be32(x[1]), be32(x[0]), be32(y[1]), be32(y[0])]);
}

export function contractProof(p: SnarkjsProof): ContractProof {
  return { a: g1Bytes(p.pi_a), b: g2Bytes(p.pi_b), c: g1Bytes(p.pi_c) };
}

const rustBytes = (b: Buffer) => {
  const rows: string[] = [];
  for (let i = 0; i < b.length; i += 16) rows.push("        " + [...b.subarray(i, i + 16)].map((x) => `0x${x.toString(16).padStart(2, "0")}`).join(", ") + ",");
  return rows.join("\n");
};

/** The contract's `zk_vk.rs` for a snarkjs verification key. */
export function verificationKeyRust(vk: SnarkjsVerificationKey, note: string): string {
  if (vk.IC.length !== vk.nPublic + 1) throw new Error("IC length does not match nPublic");
  const g1c = (name: string, p: readonly string[]) => `pub const ${name}: [u8; 64] = [\n${rustBytes(g1Bytes(p)).replaceAll("        ", "    ")}\n];`;
  const g2c = (name: string, p: readonly (readonly string[])[]) => `pub const ${name}: [u8; 128] = [\n${rustBytes(g2Bytes(p)).replaceAll("        ", "    ")}\n];`;
  return [
    "//! Groth16 verification key of circuits/payline_receipt.circom, in the host's byte encoding.",
    `//! ${note}`,
    "//! Do not edit by hand.",
    "",
    g1c("ALPHA_G1", vk.vk_alpha_1),
    "",
    g2c("BETA_G2", vk.vk_beta_2),
    "",
    g2c("GAMMA_G2", vk.vk_gamma_2),
    "",
    g2c("DELTA_G2", vk.vk_delta_2),
    "",
    `pub const IC: [[u8; 64]; ${vk.IC.length}] = [`,
    ...vk.IC.map((p) => `    [\n${rustBytes(g1Bytes(p))}\n    ],`),
    "];",
    "",
  ].join("\n");
}
