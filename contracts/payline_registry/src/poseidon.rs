//! Poseidon hash with two inputs over BN254, through Stellar's
//! `poseidon_permutation` host function (Protocol 25, CAP-75).
//!
//! `hash2(a, b)` is circomlib's `Poseidon(2)`: the permutation of `[0, a, b]`
//! with circomlib's constants, first element out. The circuit in
//! `circuits/payline_receipt.circom` uses the same function, so a hash made
//! here equals the hash the proof is made over.

use soroban_sdk::{symbol_short, vec, Env, Vec, U256};

use crate::poseidon_params::{MDS, ROUNDS_F, ROUNDS_P, ROUND_CONSTANTS};

/// BN254 scalar field order r, as four big-endian u64 limbs.
pub const FR_MODULUS: [u64; 4] = [
    0x30644e72e131a029,
    0xb85045b68181585d,
    0x2833e84879b97091,
    0x43e1f593f0000001,
];

pub fn u256(env: &Env, limbs: &[u64; 4]) -> U256 {
    U256::from_parts(env, limbs[0], limbs[1], limbs[2], limbs[3])
}

/// The field order r. A value at or above it is not a field element.
pub fn modulus(env: &Env) -> U256 {
    u256(env, &FR_MODULUS)
}

/// The permutation constants, built once per contract call and reused for every hash in it.
pub struct Poseidon {
    env: Env,
    mds: Vec<Vec<U256>>,
    rc: Vec<Vec<U256>>,
}

impl Poseidon {
    pub fn new(env: &Env) -> Self {
        let mut mds = Vec::new(env);
        for row in MDS.iter() {
            let mut r = Vec::new(env);
            for limbs in row.iter() {
                r.push_back(u256(env, limbs));
            }
            mds.push_back(r);
        }
        let mut rc = Vec::new(env);
        for row in ROUND_CONSTANTS.iter() {
            let mut r = Vec::new(env);
            for limbs in row.iter() {
                r.push_back(u256(env, limbs));
            }
            rc.push_back(r);
        }
        Poseidon {
            env: env.clone(),
            mds,
            rc,
        }
    }

    /// circomlib `Poseidon(2)([a, b])`. Callers pass field elements (< r) only:
    /// the host reduces larger values silently, which would allow collisions.
    pub fn hash2(&self, a: &U256, b: &U256) -> U256 {
        let input = vec![
            &self.env,
            U256::from_u32(&self.env, 0),
            a.clone(),
            b.clone(),
        ];
        let out = self.env.crypto_hazmat().poseidon_permutation(
            &input,
            symbol_short!("BN254"),
            3,
            5,
            ROUNDS_F,
            ROUNDS_P,
            &self.mds,
            &self.rc,
        );
        out.get_unchecked(0)
    }
}
