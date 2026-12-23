extern crate std;

use super::*;
use ml_dsa::{Keypair, MlDsa65, SigningKey, B32};
use soroban_sdk::{testutils::Address as _, Address};
use std::vec::Vec as StdVec;

struct Key {
    public: StdVec<u8>,
    signing: ml_dsa::ExpandedSigningKey<MlDsa65>,
}

fn key(seed: u8) -> Key {
    let pair = SigningKey::<MlDsa65>::from_seed(&B32::from([seed; 32]));
    Key {
        public: pair.verifying_key().encode().to_vec(),
        signing: pair.expanded_key().clone(),
    }
}

fn sign(k: &Key, message: &[u8], context: &[u8]) -> StdVec<u8> {
    let sig = k.signing.sign_deterministic(message, context).unwrap();
    let mut out = k.public.clone();
    out.extend_from_slice(&sig.encode());
    out
}

fn setup() -> (Env, MlDsaVerifierClient<'static>) {
    let e = Env::default();
    e.cost_estimate().budget().reset_unlimited();
    let id = e.register(MlDsaVerifier, ());
    let client = MlDsaVerifierClient::new(&e, &id);
    (e, client)
}

fn commit(e: &Env, k: &Key) -> BytesN<32> {
    e.crypto().sha256(&Bytes::from_slice(e, &k.public)).into()
}

#[test]
fn accepts_a_signature_by_the_committed_key() {
    let (e, v) = setup();
    let k = key(7);
    let digest = [9u8; 32];
    let sig = sign(&k, &digest, CONTEXT);
    assert_eq!(k.public.len() as u32, PUBLIC_KEY_LEN);
    assert_eq!(sig.len() as u32, PUBLIC_KEY_LEN + SIGNATURE_LEN);
    assert!(v.verify(
        &Bytes::from_slice(&e, &digest),
        &commit(&e, &k),
        &Bytes::from_slice(&e, &sig)
    ));
}

#[test]
fn refuses_another_key_even_with_a_valid_signature() {
    let (e, v) = setup();
    let (owner, attacker) = (key(1), key(2));
    let digest = [9u8; 32];
    let sig = sign(&attacker, &digest, CONTEXT);
    assert!(!v.verify(
        &Bytes::from_slice(&e, &digest),
        &commit(&e, &owner),
        &Bytes::from_slice(&e, &sig)
    ));
}

#[test]
fn refuses_a_signature_over_another_digest() {
    let (e, v) = setup();
    let k = key(3);
    let sig = sign(&k, &[1u8; 32], CONTEXT);
    assert!(v
        .try_verify(
            &Bytes::from_slice(&e, &[2u8; 32]),
            &commit(&e, &k),
            &Bytes::from_slice(&e, &sig)
        )
        .is_err());
}

#[test]
fn refuses_a_signature_made_under_another_context() {
    let (e, v) = setup();
    let k = key(4);
    let digest = [5u8; 32];
    let sig = sign(&k, &digest, b"");
    assert!(v
        .try_verify(
            &Bytes::from_slice(&e, &digest),
            &commit(&e, &k),
            &Bytes::from_slice(&e, &sig)
        )
        .is_err());
}

#[test]
fn refuses_malformed_signature_data() {
    let (e, v) = setup();
    let k = key(5);
    let mut sig = sign(&k, &[0u8; 32], CONTEXT);
    sig.pop();
    let res = v.try_verify(
        &Bytes::from_slice(&e, &[0u8; 32]),
        &commit(&e, &k),
        &Bytes::from_slice(&e, &sig),
    );
    assert_eq!(res, Err(Ok(VerifierError::BadSignatureData.into())));
}

#[test]
fn canonical_key_is_the_commitment() {
    let (e, v) = setup();
    let c = BytesN::from_array(&e, &[8u8; 32]);
    assert_eq!(v.canonicalize_key(&c), Bytes::from(c.clone()));
    let _ = Address::generate(&e);
    assert_eq!(
        v.batch_canonicalize_key(&soroban_sdk::vec![&e, c.clone()])
            .get(0)
            .unwrap(),
        Bytes::from(c)
    );
}
