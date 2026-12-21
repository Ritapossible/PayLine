//! The part of `payline_bank_proof` the registry reads, when an admin has
//! required bank proofs (`set_bank_proof`). The config type mirrors the bank
//! proof contract's exactly (same names, fields and order).

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, String, Vec};

use crate::types::ReceiptSource;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BankProofConfig {
    pub registry: Address,
    pub attestors: Vec<BytesN<20>>,
    pub endpoint: String,
}

#[allow(dead_code)]
#[contractclient(name = "BankProofClient")]
pub trait BankProof {
    fn config(env: Env) -> BankProofConfig;
    /// The bank's transfer id, when the stored proof shows a final, successful transfer.
    fn final_transfer_id(env: Env, source: ReceiptSource) -> Option<String>;
}
