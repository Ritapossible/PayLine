//! ML-DSA-65 signature checker for the PayLine treasury smart account.
//!
//! A post-quantum signer for OpenZeppelin's smart account (`stellar-accounts`
//! 0.8.0, the account in `contracts/treasury_account`), using the ML-DSA
//! verification Protocol 30 added to the host (`verify_sig_ml_dsa_65`, NIST
//! FIPS 204, security category 3). It holds no state, so one deployment
//! serves every account.
//!
//! The account stores at most 256 bytes of key data per signer and an
//! ML-DSA-65 public key is 1,952 bytes, so the signer is a commitment:
//!
//! * `key_data` (stored in the account): SHA-256 of the encoded public key,
//!   32 bytes.
//! * `sig_data` (sent with each authorization): the encoded public key
//!   (1,952 bytes) followed by the signature (3,309 bytes).
//!
//! `verify` returns true only if the public key hashes to `key_data` and the
//! signature is a valid ML-DSA-65 signature of the account's authorization
//! digest, under the context string [`CONTEXT`]. The context ties a signature
//! to this use, so a signature the same key made for something else can't be
//! replayed here.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, panic_with_error, Bytes, BytesN, Env, Vec,
};

/// Encoded ML-DSA-65 verifying key length (FIPS 204).
pub const PUBLIC_KEY_LEN: u32 = 1952;
/// Encoded ML-DSA-65 signature length (FIPS 204).
pub const SIGNATURE_LEN: u32 = 3309;
/// The FIPS 204 context string every PayLine treasury signature is made under.
pub const CONTEXT: &[u8] = b"payline treasury v1";

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VerifierError {
    /// `sig_data` is not a 1,952-byte public key followed by a 3,309-byte signature.
    BadSignatureData = 1,
}

#[contract]
pub struct MlDsaVerifier;

#[contractimpl]
impl MlDsaVerifier {
    /// Checks one authorization. The host aborts the call if the ML-DSA check
    /// fails, which fails the authorization the same way `false` does.
    pub fn verify(e: Env, signature_payload: Bytes, key_data: BytesN<32>, sig_data: Bytes) -> bool {
        if sig_data.len() != PUBLIC_KEY_LEN + SIGNATURE_LEN {
            panic_with_error!(&e, VerifierError::BadSignatureData)
        }
        let public_key = sig_data.slice(0..PUBLIC_KEY_LEN);
        if e.crypto().sha256(&public_key).to_bytes() != key_data {
            return false;
        }
        let public_key: BytesN<1952> = public_key
            .try_into()
            .unwrap_or_else(|_| panic_with_error!(&e, VerifierError::BadSignatureData));
        let signature: BytesN<3309> = sig_data
            .slice(PUBLIC_KEY_LEN..)
            .try_into()
            .unwrap_or_else(|_| panic_with_error!(&e, VerifierError::BadSignatureData));
        e.crypto().ml_dsa_65_verify(
            &public_key,
            &signature_payload,
            &signature,
            &Bytes::from_slice(&e, CONTEXT),
        );
        true
    }

    /// The key's identity for duplicate checks: the 32-byte commitment itself.
    pub fn canonicalize_key(_e: Env, key_data: BytesN<32>) -> Bytes {
        key_data.into()
    }

    pub fn batch_canonicalize_key(e: Env, keys_data: Vec<BytesN<32>>) -> Vec<Bytes> {
        let mut out = Vec::new(&e);
        for key in keys_data.iter() {
            out.push_back(key.into());
        }
        out
    }
}

#[cfg(test)]
mod test;
