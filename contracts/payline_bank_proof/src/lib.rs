//! Payline bank proof: a zkTLS proof of the bank partner's answer to a
//! Payline transfer, checked on chain and kept next to the receipt.
//!
//! The USDC side of every Payline payment is proved by the registry. The naira
//! side rested on the anchor's word. Here the anchor sends the bank transfer
//! through a Reclaim attestor, which watches the TLS session with the bank
//! partner's API and signs what the partner answered. This contract:
//!
//! - reads the receipt from `payline_registry`, and rebuilds the exact request
//!   the claim must describe from it: the partner's endpoint, the receipt's
//!   naira amount and its transfer reference (`claim.rs`);
//! - rebuilds the claim's context from the bank's answer: its code, the
//!   transfer id it gave, its status and the amount (which must equal the
//!   receipt's). Reclaim's attestor only signs a 2xx answer, so a refusal
//!   cannot be proved; a refused transfer moved no naira and is refunded;
//! - hashes both into the claim identifier and recovers the attestor's
//!   secp256k1 signature, which must come from one of the attestors fixed in
//!   the constructor;
//! - keeps one proof per receipt. Anyone may submit it: the proof is the
//!   authority, not the sender. A proof of a transfer still in progress (for
//!   example `PENDING_BILLING`) can later be replaced, once, by a proof that
//!   the same transfer reached `SUCCESS`; a final proof is never replaced.
//!   `is_final` and `final_transfer_id` say whether the stored proof is final.
//! - refuses a receipt that was refunded, and a claim whose status says the
//!   transfer failed or was reversed.
//!
//! The account number, account name and bank code are secret parameters of
//! the request: the attestor saw them go to the bank (inside TLS), but they
//! are never in the claim and never on chain, so **the proof does not show
//! which account received the naira**. What this proves and what it does not
//! is in `docs/BANK_PROOF.md`.
//!
//! No admin, no upgrade, no setter. A new attestor or endpoint means a new
//! deploy.
#![no_std]

mod claim;
pub mod registry;

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, BytesN, Env,
    String, Vec,
};

use registry::RegistryClient;
pub use registry::{Receipt, ReceiptSource, ReceiptStatus};

/// About 7 days of 5-second ledgers; renewed by any call once below half.
/// Longer renewals renew the code too, which cost testnet over 100 XLM a call in December 2026.
const INSTANCE_TTL: u32 = 120_960;
/// A claim may be dated up to five minutes after the ledger, for clock skew.
const MAX_CLOCK_SKEW: u64 = 300;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The constructor was given no attestor, or an endpoint that is not plain https.
    InvalidConfig = 1,
    /// The registry has no receipt for this source.
    ReceiptNotFound = 2,
    /// The receipt has no naira leg, so there is no bank transfer to prove.
    NoNairaLeg = 3,
    /// A field of the claim is empty, too long, or has a character it may not.
    InvalidClaim = 4,
    /// The bank's amount is not the receipt's.
    AmountMismatch = 5,
    /// The signature does not recover to an allowed attestor for this claim.
    BadSignature = 6,
    /// This receipt already has a bank proof.
    ProofExists = 7,
    /// The claim is dated in the future.
    ClaimFromFuture = 8,
    /// The receipt was refunded: there is no paid transfer to prove.
    ReceiptRefunded = 9,
    /// The bank's status says the transfer failed or was reversed.
    TransferFailed = 10,
    /// A final proof replacing a pending one must be for the same transfer,
    /// observed later.
    TransferMismatch = 11,
}

/// The values the attestor extracted from an accepted transfer.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AcceptedTransfer {
    /// Naira as the bank wrote it, e.g. "1500" or "1500.5".
    pub amount: String,
    /// The bank's status, e.g. "PENDING_BILLING" or "SUCCESS".
    pub status: String,
    /// The bank's own transfer id.
    pub transfer_id: String,
}

/// The bank's status for a transfer that has settled. Nomba's (see
/// `packages/bank-rail/src/nomba.ts`, `mapStatus`).
const FINAL_STATUS: &str = "SUCCESS";
/// Statuses that mean the transfer failed or was reversed.
const FAILED_STATUSES: [&str; 4] = [
    "REFUND",
    "REVERSED_BY_VENDOR",
    "CANCELLED",
    "PAYMENT_FAILED",
];

fn is_final_status(env: &Env, status: &String) -> bool {
    *status == String::from_str(env, FINAL_STATUS)
}

fn is_failed_status(env: &Env, status: &String) -> bool {
    FAILED_STATUSES
        .iter()
        .any(|s| *status == String::from_str(env, s))
}

/// One Reclaim claim about a Payline transfer, with its attestor signature.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TransferClaim {
    /// The bank's response code: "00", or "201" for an accepted transfer still processing.
    pub code: String,
    /// The bank's description, e.g. "SUCCESS".
    pub description: String,
    pub accepted: AcceptedTransfer,
    /// The attestor's hash of the request (`providerHash` in the context).
    pub provider_hash: BytesN<32>,
    /// The claim owner: the prover's session address.
    pub owner: BytesN<20>,
    pub timestamp_s: u64,
    pub epoch: u32,
    /// r, s and v (27 or 28), as Reclaim returns it.
    pub signature: BytesN<65>,
}

/// A checked bank proof, stored per receipt.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BankProof {
    pub source: ReceiptSource,
    pub code: String,
    pub description: String,
    /// The bank's status for the transfer, e.g. "PENDING_BILLING" or "SUCCESS".
    pub status: String,
    /// The bank's own transfer id.
    pub transfer_id: String,
    /// The naira the bank accepted, in kobo: always the receipt's.
    pub amount_kobo: i128,
    /// The Reclaim claim identifier that was signed.
    pub claim_id: BytesN<32>,
    /// The attestor's Ethereum-style address.
    pub attestor: BytesN<20>,
    /// When the attestor saw the bank's answer (Unix seconds).
    pub observed_at: u64,
    pub ledger: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    pub registry: Address,
    pub attestors: Vec<BytesN<20>>,
    /// The bank partner's transfer endpoint, e.g. https://sandbox.nomba.com/v2/transfers/bank.
    pub endpoint: String,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    Proof(ReceiptSource),
}

#[contractevent(topics = ["bank_proved"])]
pub struct BankProved {
    #[topic]
    pub source: ReceiptSource,
    pub transfer_id: String,
    pub status: String,
    pub claim_id: BytesN<32>,
}

#[contract]
pub struct BankProofContract;

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .expect("constructor sets the config")
}

/// About 7 days of 5-second ledgers. Rent is charged for every ledger an
/// entry is kept alive, so renewing to the network maximum (about 180 days)
/// costs far more and on 22 Dec 2026 cost more than one transaction may carry.
/// A lapsed persistent entry is archived, not deleted, and can be restored.
const ENTRY_TTL: u32 = 120_960;

fn load_proof(env: &Env, source: &ReceiptSource) -> Option<BankProof> {
    let key = DataKey::Proof(source.clone());
    let proof: Option<BankProof> = env.storage().persistent().get(&key);
    if proof.is_some() {
        let extend_to = ENTRY_TTL.min(env.storage().max_ttl());
        env.storage()
            .persistent()
            .extend_ttl(&key, extend_to / 2, extend_to);
    }
    proof
}

fn bump_instance(env: &Env) {
    let extend_to = INSTANCE_TTL.min(env.storage().max_ttl());
    env.storage()
        .instance()
        .extend_ttl(extend_to / 2, extend_to);
}

fn upper_or_underscore(b: u8) -> bool {
    b.is_ascii_uppercase() || b == b'_'
}
fn digit(b: u8) -> bool {
    b.is_ascii_digit()
}
fn transfer_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}
fn endpoint_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b':' | b'/' | b'.' | b'-' | b'_')
}

fn check_claim(env: &Env, claim: &TransferClaim) -> Result<(), Error> {
    claim::check_field(&claim.code, 3, digit)?;
    if claim.code != String::from_str(env, "00") && claim.code != String::from_str(env, "201") {
        return Err(Error::InvalidClaim);
    }
    claim::check_field(&claim.description, 40, upper_or_underscore)?;
    claim::check_field(&claim.accepted.status, 32, upper_or_underscore)?;
    claim::check_field(&claim.accepted.transfer_id, 93, transfer_id_char)?;
    // The amount is parsed, and so checked, where it is compared.
    Ok(())
}

#[contractimpl]
impl BankProofContract {
    pub fn __constructor(
        env: Env,
        registry: Address,
        attestors: Vec<BytesN<20>>,
        endpoint: String,
    ) -> Result<(), Error> {
        if attestors.is_empty() {
            return Err(Error::InvalidConfig);
        }
        claim::check_field(&endpoint, 120, endpoint_char).map_err(|_| Error::InvalidConfig)?;
        let len = endpoint.len() as usize;
        let mut text = [0u8; 120];
        endpoint.copy_into_slice(&mut text[..len]);
        if len < 9 || &text[..8] != b"https://" {
            return Err(Error::InvalidConfig);
        }
        env.storage().instance().set(
            &DataKey::Config,
            &Config {
                registry,
                attestors,
                endpoint,
            },
        );
        bump_instance(&env);
        Ok(())
    }

    /// Checks a Reclaim claim about the bank transfer for `source` and records
    /// it. Anyone may call this; the attestor's signature is the authority.
    ///
    /// A stored proof is final once its status is `SUCCESS`. Until then, a
    /// new claim that the same transfer reached `SUCCESS`, observed later,
    /// replaces it; anything else is refused with `ProofExists`.
    pub fn prove_transfer(
        env: Env,
        source: ReceiptSource,
        claim: TransferClaim,
    ) -> Result<BankProof, Error> {
        bump_instance(&env);
        let key = DataKey::Proof(source.clone());
        let existing: Option<BankProof> = env.storage().persistent().get(&key);
        if let Some(old) = &existing {
            if is_final_status(&env, &old.status) || !is_final_status(&env, &claim.accepted.status)
            {
                return Err(Error::ProofExists);
            }
        }
        let cfg = config(&env);
        check_claim(&env, &claim)?;
        if is_failed_status(&env, &claim.accepted.status) {
            return Err(Error::TransferFailed);
        }
        if claim.timestamp_s > env.ledger().timestamp().saturating_add(MAX_CLOCK_SKEW) {
            return Err(Error::ClaimFromFuture);
        }

        let receipt = match RegistryClient::new(&env, &cfg.registry).try_receipt(&source) {
            Ok(Ok(r)) => r,
            _ => return Err(Error::ReceiptNotFound),
        };
        if receipt.ngn_out <= 0 {
            return Err(Error::NoNairaLeg);
        }
        if receipt.status == ReceiptStatus::Refunded {
            return Err(Error::ReceiptRefunded);
        }
        let amount_kobo = claim::parse_naira(&claim.accepted.amount)?;
        if amount_kobo != receipt.ngn_out {
            return Err(Error::AmountMismatch);
        }

        // Rebuild what the attestor must have signed, from the receipt.
        let reference = claim::reference(&env, &source);
        let parameters = claim::parameters(&env, &cfg.endpoint, &reference, receipt.ngn_out)?;
        let context = claim::context(&env, &reference, &claim);
        let claim_id = claim::identifier(&env, &parameters, &context);
        let digest = claim::signed_digest(&env, &claim_id, &claim);

        let sig = claim.signature.to_array();
        let v = sig[64];
        if v != 27 && v != 28 {
            return Err(Error::BadSignature);
        }
        let mut rs = [0u8; 64];
        rs.copy_from_slice(&sig[..64]);
        let public_key = env
            .crypto()
            .secp256k1_recover(&digest, &BytesN::from_array(&env, &rs), (v - 27) as u32)
            .to_array();
        let mut uncompressed = soroban_sdk::Bytes::new(&env);
        uncompressed.extend_from_slice(&public_key[1..]);
        let hashed = env.crypto().keccak256(&uncompressed).to_array();
        let mut address = [0u8; 20];
        address.copy_from_slice(&hashed[12..]);
        let attestor = BytesN::from_array(&env, &address);
        if !cfg.attestors.contains(&attestor) {
            return Err(Error::BadSignature);
        }
        if let Some(old) = &existing {
            if old.transfer_id != claim.accepted.transfer_id || claim.timestamp_s <= old.observed_at
            {
                return Err(Error::TransferMismatch);
            }
        }

        let proof = BankProof {
            source: source.clone(),
            code: claim.code,
            description: claim.description,
            status: claim.accepted.status.clone(),
            transfer_id: claim.accepted.transfer_id.clone(),
            amount_kobo,
            claim_id: BytesN::from_array(&env, &claim_id),
            attestor,
            observed_at: claim.timestamp_s,
            ledger: env.ledger().sequence(),
        };
        env.storage().persistent().set(&key, &proof);
        let extend_to = ENTRY_TTL.min(env.storage().max_ttl());
        env.storage()
            .persistent()
            .extend_ttl(&key, extend_to / 2, extend_to);
        BankProved {
            source,
            transfer_id: proof.transfer_id.clone(),
            status: proof.status.clone(),
            claim_id: proof.claim_id.clone(),
        }
        .publish(&env);
        Ok(proof)
    }

    /// The bank proof for a receipt, if one was recorded.
    pub fn proof(env: Env, source: ReceiptSource) -> Option<BankProof> {
        load_proof(&env, &source)
    }

    /// Whether the stored proof shows the transfer settled (`SUCCESS`), not
    /// only accepted. False when there is no proof.
    pub fn is_final(env: Env, source: ReceiptSource) -> bool {
        load_proof(&env, &source).is_some_and(|p| is_final_status(&env, &p.status))
    }

    /// The bank's transfer id when the stored proof is final, else none. The
    /// registry reads this before `mark_bank_paid` when bank proofs are required.
    pub fn final_transfer_id(env: Env, source: ReceiptSource) -> Option<String> {
        load_proof(&env, &source)
            .filter(|p| is_final_status(&env, &p.status))
            .map(|p| p.transfer_id)
    }

    /// The transfer reference Payline sends the bank for a receipt.
    pub fn reference(env: Env, source: ReceiptSource) -> String {
        let bytes = claim::reference(&env, &source);
        let mut buf = [0u8; 64];
        let len = bytes.len() as usize;
        bytes.copy_into_slice(&mut buf[..len]);
        String::from_bytes(&env, &buf[..len])
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }
}

#[cfg(test)]
mod test;
