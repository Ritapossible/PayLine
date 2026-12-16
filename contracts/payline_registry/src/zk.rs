//! Private receipts: a Poseidon Merkle tree of paid receipts and a Groth16
//! verifier over BN254.
//!
//! - `commit_receipt` hashes a **paid** receipt as the contract stores it
//!   (never values from the caller) together with the holder's commitment,
//!   and appends that leaf to the tree. Only the payee's owner (payroll) or
//!   the settler (single payouts) can commit, once per receipt.
//! - `verify_receipt_proof` checks a proof that some leaf under a known root
//!   has a rate, date, gap, fee and naira amount inside the claimed bounds,
//!   and that the prover holds the leaf's secret. It never learns which leaf.
//!
//! Nothing here writes to a receipt, a payee, a destination or the config.

use soroban_sdk::{
    crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine},
    BytesN, Env, Vec, U256,
};

use crate::poseidon::{modulus, u256, Poseidon};
use crate::types::{Error, Receipt, ReceiptClaim, ReceiptProof, ReceiptSource};
use crate::zk_vk;

/// 2^16 = 65,536 receipts. Enough for the hackathon; a deeper tree only
/// changes this number, `ZEROS` and the circuit's `levels`.
pub const TREE_DEPTH: u32 = 16;

/// "payline-receipt-v1" as a number: the first input of every leaf.
pub const LEAF_VERSION: [u64; 4] = [0, 0x7061, 0x796c696e652d7265, 0x63656970742d7631];

/// zero[0] = 0, zero[i + 1] = Poseidon(zero[i], zero[i]): the empty subtree at each level.
/// `tree_zeros_are_poseidon_of_the_level_below` recomputes them.
pub const ZEROS: [[u64; 4]; 17] = include!("zk_zeros.in");

/// 2^31: added to `gap_bps` (an i32) so it is a non-negative field element.
pub const GAP_OFFSET: i64 = 1 << 31;

/// Values the circuit range-checks to 64 bits. Every receipt amount and rate is far below this.
const MAX_BOUND: i128 = u64::MAX as i128;

fn from_i128(env: &Env, v: i128) -> Result<U256, Error> {
    if v < 0 {
        return Err(Error::InvalidField);
    }
    let v = v as u128;
    Ok(U256::from_parts(env, 0, 0, (v >> 64) as u64, v as u64))
}

fn from_u64(env: &Env, v: u64) -> U256 {
    U256::from_parts(env, 0, 0, 0, v)
}

/// Source as one field element: kind * 2^128 + id * 2^64 + payee_id (kind 0 payroll, 1 payout).
pub fn source_field(env: &Env, source: &ReceiptSource) -> U256 {
    match source {
        ReceiptSource::Payroll(run_id, payee_id) => {
            U256::from_parts(env, 0, 0, *run_id, *payee_id as u64)
        }
        ReceiptSource::Payout(payout_id) => U256::from_parts(env, 0, 1, *payout_id, 0),
    }
}

/// The 32-byte bank HMAC as two 128-bit field elements (high, low). None is (0, 0).
fn bank_fields(env: &Env, bank_ref: &Option<BytesN<32>>) -> (U256, U256) {
    match bank_ref {
        None => (from_u64(env, 0), from_u64(env, 0)),
        Some(b) => {
            let a = b.to_array();
            let word = |i: usize| {
                let mut w = [0u8; 8];
                w.copy_from_slice(&a[i..i + 8]);
                u64::from_be_bytes(w)
            };
            (
                U256::from_parts(env, 0, 0, word(0), word(8)),
                U256::from_parts(env, 0, 0, word(16), word(24)),
            )
        }
    }
}

pub fn gap_field(env: &Env, gap_bps: i32) -> U256 {
    from_u64(env, (gap_bps as i64 + GAP_OFFSET) as u64)
}

/// The leaf of a paid receipt: a Poseidon chain over its fields, ending with the holder.
/// Order: version, source, bank_hi, bank_lo, gross_usdc, ngn_out, executed_rate,
/// reference_rate, reference_date, gap_bps + 2^31, fee_usdc, ledger, holder.
pub fn receipt_leaf(
    env: &Env,
    p: &Poseidon,
    receipt: &Receipt,
    holder: &U256,
) -> Result<U256, Error> {
    let (bank_hi, bank_lo) = bank_fields(env, &receipt.bank_ref);
    let fields = [
        source_field(env, &receipt.source),
        bank_hi,
        bank_lo,
        from_i128(env, receipt.gross_usdc)?,
        from_i128(env, receipt.ngn_out)?,
        from_i128(env, receipt.executed_rate)?,
        from_i128(env, receipt.reference_rate)?,
        from_u64(env, receipt.reference_date as u64),
        gap_field(env, receipt.gap_bps),
        from_i128(env, receipt.fee_usdc)?,
        from_u64(env, receipt.ledger as u64),
        holder.clone(),
    ];
    let mut h = u256(env, &LEAF_VERSION);
    for f in fields.iter() {
        h = p.hash2(&h, f);
    }
    Ok(h)
}

/// A field element: non-zero where `nonzero`, and below r.
pub fn check_field(env: &Env, v: &U256, nonzero: bool) -> Result<(), Error> {
    if *v >= modulus(env) || (nonzero && *v == from_u64(env, 0)) {
        return Err(Error::InvalidField);
    }
    Ok(())
}

/// Public inputs in the circuit's order: the output first, then the public inputs as declared.
fn public_inputs(env: &Env, c: &ReceiptClaim) -> Result<Vec<Bn254Fr>, Error> {
    for bound in [c.rate_min, c.rate_max, c.max_fee_usdc, c.ngn_min, c.ngn_max] {
        if !(0..=MAX_BOUND).contains(&bound) {
            return Err(Error::InvalidField);
        }
    }
    check_field(env, &c.context, false)?;
    check_field(env, &c.receipt_tag, false)?;
    check_field(env, &c.root, false)?;
    let values = [
        c.receipt_tag.clone(),
        c.root.clone(),
        from_i128(env, c.rate_min)?,
        from_i128(env, c.rate_max)?,
        from_u64(env, c.reference_date as u64),
        gap_field(env, c.max_gap_bps),
        from_i128(env, c.max_fee_usdc)?,
        from_i128(env, c.ngn_min)?,
        from_i128(env, c.ngn_max)?,
        c.context.clone(),
    ];
    let mut out = Vec::new(env);
    for v in values.iter() {
        out.push_back(Bn254Fr::from_u256(v.clone()));
    }
    Ok(out)
}

fn g1(env: &Env, bytes: &[u8; 64]) -> Bn254G1Affine {
    Bn254G1Affine::from_bytes(BytesN::from_array(env, bytes))
}

fn g2(env: &Env, bytes: &[u8; 128]) -> Bn254G2Affine {
    Bn254G2Affine::from_bytes(BytesN::from_array(env, bytes))
}

/// Groth16 check: e(-A, B) * e(alpha, beta) * e(vk_x, gamma) * e(C, delta) == 1,
/// with vk_x = IC[0] + sum(input_i * IC[i]). Points that are not on the curve
/// (or, for G2, not in the subgroup) make the host abort the call.
pub fn verify(env: &Env, proof: &ReceiptProof, claim: &ReceiptClaim) -> Result<bool, Error> {
    let inputs = public_inputs(env, claim)?;
    if inputs.len() as usize + 1 != zk_vk::IC.len() {
        return Err(Error::InvalidField);
    }
    let bn = env.crypto().bn254();
    let mut points = Vec::new(env);
    for p in zk_vk::IC[1..].iter() {
        points.push_back(g1(env, p));
    }
    let vk_x = bn.g1_add(&g1(env, &zk_vk::IC[0]), &bn.g1_msm(points, inputs));

    let a = Bn254G1Affine::from_bytes(proof.a.clone());
    let b = Bn254G2Affine::from_bytes(proof.b.clone());
    let c = Bn254G1Affine::from_bytes(proof.c.clone());
    let g1s = soroban_sdk::vec![env, -&a, g1(env, &zk_vk::ALPHA_G1), vk_x, c];
    let g2s = soroban_sdk::vec![
        env,
        b,
        g2(env, &zk_vk::BETA_G2),
        g2(env, &zk_vk::GAMMA_G2),
        g2(env, &zk_vk::DELTA_G2)
    ];
    Ok(bn.pairing_check(g1s, g2s))
}
