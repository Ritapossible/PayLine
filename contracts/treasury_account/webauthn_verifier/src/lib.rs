//! Passkey (WebAuthn, secp256r1) signature checker for the PayLine treasury
//! account.
//!
//! It holds no state, so one deployment serves every treasury. The checking
//! itself is OpenZeppelin's `stellar_accounts::verifiers::webauthn` (MIT):
//! it confirms the challenge is the digest the account asked for, that the
//! user was present and verified (PIN, fingerprint or face), and that the
//! secp256r1 signature is valid for the stored public key.
//!
//! `key_data` is the 65-byte uncompressed public key, optionally followed by
//! the passkey's credential ID (kept so the browser can find the passkey).
//! `sig_data` is the XDR of [`WebAuthnSigData`].
#![no_std]

use soroban_sdk::{contract, contractimpl, xdr::FromXdr, Bytes, BytesN, Env, Vec};
use stellar_accounts::verifiers::{
    utils::extract_from_bytes,
    webauthn::{self, WebAuthnSigData},
    Verifier,
};

#[contract]
pub struct PasskeyVerifier;

#[contractimpl]
impl Verifier for PasskeyVerifier {
    type KeyData = Bytes;
    type SigData = Bytes;

    fn verify(e: &Env, signature_payload: Bytes, key_data: Bytes, sig_data: Bytes) -> bool {
        let sig = WebAuthnSigData::from_xdr(e, &sig_data).expect("sig_data is WebAuthnSigData XDR");
        let public_key: BytesN<65> =
            extract_from_bytes(e, &key_data, 0..65).expect("key_data starts with a 65-byte key");
        webauthn::verify(e, &signature_payload, &public_key, &sig)
    }

    fn canonicalize_key(e: &Env, key_data: Bytes) -> Bytes {
        webauthn::canonicalize_key(e, &key_data)
    }

    fn batch_canonicalize_key(e: &Env, keys_data: Vec<Bytes>) -> Vec<Bytes> {
        webauthn::batch_canonicalize_key(e, &keys_data)
    }
}
