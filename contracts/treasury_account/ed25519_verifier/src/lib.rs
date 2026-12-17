//! Ed25519 signature checker for the PayLine treasury account.
//!
//! This is how a server key (the "API key" signer used for balance mode)
//! signs for the treasury. It holds no state, so one deployment serves every
//! treasury. The checking is OpenZeppelin's
//! `stellar_accounts::verifiers::ed25519` (MIT).
//!
//! `key_data` is the 32-byte Ed25519 public key and `sig_data` the 64-byte
//! signature over the digest the account asked for.
#![no_std]

use soroban_sdk::{contract, contractimpl, Bytes, BytesN, Env, Vec};
use stellar_accounts::verifiers::{ed25519, Verifier};

#[contract]
pub struct Ed25519Verifier;

#[contractimpl]
impl Verifier for Ed25519Verifier {
    type KeyData = BytesN<32>;
    type SigData = BytesN<64>;

    fn verify(
        e: &Env,
        signature_payload: Bytes,
        key_data: BytesN<32>,
        sig_data: BytesN<64>,
    ) -> bool {
        ed25519::verify(e, &signature_payload, &key_data, &sig_data)
    }

    fn canonicalize_key(e: &Env, key_data: BytesN<32>) -> Bytes {
        ed25519::canonicalize_key(e, &key_data)
    }

    fn batch_canonicalize_key(e: &Env, keys_data: Vec<BytesN<32>>) -> Vec<Bytes> {
        ed25519::batch_canonicalize_key(e, &keys_data)
    }
}
