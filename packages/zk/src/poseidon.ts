// circomlib Poseidon(2) over BN254 in plain bigint, matching the contract's
// `poseidon_permutation` host call and the circuit. Used to compute holders,
// leaves and claims off-chain; slow next to a native library, fast enough for
// a few hundred hashes.
import { MDS, ROUND_CONSTANTS, ROUNDS_F, ROUNDS_P } from "./poseidon-constants.js";

/** BN254 scalar field order. */
export const FR = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;

const mod = (v: bigint) => ((v % FR) + FR) % FR;
const pow5 = (v: bigint) => {
  const s = (v * v) % FR;
  return (((s * s) % FR) * v) % FR;
};

export function isField(v: bigint): boolean {
  return v >= 0n && v < FR;
}

/** The Poseidon permutation on a 3-element state. */
export function permute(input: readonly bigint[]): bigint[] {
  if (input.length !== 3) throw new Error("Poseidon state must have 3 elements");
  let state = input.map(mod);
  const half = ROUNDS_F / 2;
  for (let r = 0; r < ROUNDS_F + ROUNDS_P; r++) {
    const rc = ROUND_CONSTANTS[r];
    if (!rc) throw new Error("missing round constants");
    state = state.map((v, i) => mod(v + (rc[i] ?? 0n)));
    const full = r < half || r >= half + ROUNDS_P;
    state = state.map((v, i) => (full || i === 0 ? pow5(v) : v));
    state = MDS.map((row) => row.reduce((acc, m, j) => mod(acc + m * (state[j] ?? 0n)), 0n));
  }
  return state;
}

/** circomlib Poseidon(2)([a, b]). Both inputs must already be field elements. */
export function hash2(a: bigint, b: bigint): bigint {
  if (!isField(a) || !isField(b)) throw new Error("Poseidon input is not a field element");
  const out = permute([0n, a, b])[0];
  if (out === undefined) throw new Error("empty permutation output");
  return out;
}
