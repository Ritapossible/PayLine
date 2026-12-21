extern crate std;

use k256::ecdsa::SigningKey;
use payline_registry as reg;
use sha3::{Digest, Keccak256};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token::StellarAssetClient,
    vec, Address, BytesN, Env, String, Symbol, Vec,
};

use crate::{
    claim, AcceptedTransfer, BankProofContract, BankProofContractClient, Error, ReceiptSource,
    TransferClaim,
};

const ENDPOINT: &str = "https://sandbox.nomba.com/v2/transfers/bank";
/// Reclaim's public attestor, which signed REAL below.
const RECLAIM_ATTESTOR: &str = "244897572368eadf65bfbc5aec98d8e5443a9072";

/// A real proof: the anchor's zkFetch of a Nomba sandbox transfer for
/// Payout(900001), ₦1,500, signed by Reclaim's attestor on 21 Dec 2026.
mod real {
    pub const PAYOUT: u64 = 900_001;
    pub const KOBO: i128 = 150_000;
    pub const TRANSFER_ID: &str = "API-TRANSFER-613BB-56fd9c42-e9ee-4593-99bd-65599cdd2731";
    pub const STATUS: &str = "PENDING_BILLING";
    pub const PROVIDER_HASH: &str =
        "c0810fa77d85436da98b02710219792b4b15c278e9a4117c93cb7220133a4df0";
    pub const OWNER: &str = "17f3f0b9379d27e44018b3fea51092d13cf465ff";
    pub const TIMESTAMP: u64 = 1_797_854_364;
    pub const SIGNATURE: &str = "c33a76e5a0f2c52a2c58fac520159900f728c0aa2575164880a92ef2c98ef4383dbb4ce15766ffb985b6b592ab7d521e80e529ef9825fec7389c5b25b117bf2c1c";
}

// ---------------------------------------------------------------- a registry stand-in

#[contracttype]
enum MockKey {
    Receipt(reg::ReceiptSource),
}

/// Serves receipts of the registry's own type, so the mirrored types in
/// `registry.rs` are checked against the real ones on every read.
#[contract]
struct MockRegistry;

#[contractimpl]
impl MockRegistry {
    pub fn put(env: Env, receipt: reg::Receipt) {
        env.storage()
            .persistent()
            .set(&MockKey::Receipt(receipt.source.clone()), &receipt);
    }
    pub fn receipt(env: Env, source: reg::ReceiptSource) -> Result<reg::Receipt, reg::Error> {
        env.storage()
            .persistent()
            .get(&MockKey::Receipt(source))
            .ok_or(reg::Error::ReceiptNotFound)
    }
}

fn receipt(env: &Env, source: reg::ReceiptSource, ngn_out: i128) -> reg::Receipt {
    reg::Receipt {
        source,
        usdc_wallet: None,
        bank_ref: Some(BytesN::from_array(env, &[7; 32])),
        gross_usdc: 10_903_975,
        usdc_leg: 0,
        naira_leg_usdc: 10_849_726,
        ngn_out,
        executed_rate: 13_825_233_927,
        reference_rate: 13_964_884_000,
        reference_date: 20_261_218,
        gap_bps: 100,
        oracle_rate: 13_920_938_598,
        fee_usdc: 54_249,
        quote_id: String::from_str(env, "qt_01MAC45QWWB72ZHYXNCQ1ZAS3W"),
        status: reg::ReceiptStatus::Settled,
        bank_reference: None,
        refund_tx: None,
        ledger: 100,
    }
}

// ---------------------------------------------------------------- helpers

fn bytes<const N: usize>(hex_str: &str) -> [u8; N] {
    let mut out = [0u8; N];
    for i in 0..N {
        out[i] = u8::from_str_radix(&hex_str[2 * i..2 * i + 2], 16).unwrap();
    }
    out
}

fn eth_address(key: &SigningKey) -> [u8; 20] {
    let point = key.verifying_key().to_encoded_point(false);
    let hash = Keccak256::digest(&point.as_bytes()[1..]);
    let mut out = [0u8; 20];
    out.copy_from_slice(&hash[12..]);
    out
}

struct Setup {
    env: Env,
    registry: Address,
    proofs: BankProofContractClient<'static>,
}

fn setup(attestors: &[[u8; 20]]) -> Setup {
    let env = Env::default();
    env.ledger().set_timestamp(real::TIMESTAMP + 60);
    let registry = env.register(MockRegistry, ());
    let mut list = Vec::new(&env);
    for a in attestors {
        list.push_back(BytesN::from_array(&env, a));
    }
    let id = env.register(
        BankProofContract,
        (registry.clone(), list, String::from_str(&env, ENDPOINT)),
    );
    let proofs = BankProofContractClient::new(&env, &id);
    Setup {
        env,
        registry,
        proofs,
    }
}

fn put_receipt(s: &Setup, source: reg::ReceiptSource, ngn_out: i128) {
    MockRegistryClient::new(&s.env, &s.registry).put(&receipt(&s.env, source, ngn_out));
}

fn real_claim(env: &Env) -> TransferClaim {
    TransferClaim {
        code: String::from_str(env, "00"),
        description: String::from_str(env, "SUCCESS"),
        accepted: AcceptedTransfer {
            amount: String::from_str(env, "1500"),
            status: String::from_str(env, real::STATUS),
            transfer_id: String::from_str(env, real::TRANSFER_ID),
        },
        provider_hash: BytesN::from_array(env, &bytes::<32>(real::PROVIDER_HASH)),
        owner: BytesN::from_array(env, &bytes::<20>(real::OWNER)),
        timestamp_s: real::TIMESTAMP,
        epoch: 1,
        signature: BytesN::from_array(env, &bytes::<65>(real::SIGNATURE)),
    }
}

/// Signs `claim` for `source` as `key` would, using the contract's own text.
fn sign(
    env: &Env,
    key: &SigningKey,
    source: &ReceiptSource,
    kobo: i128,
    mut claim: TransferClaim,
) -> TransferClaim {
    let reference = claim::reference(env, source);
    let parameters =
        claim::parameters(env, &String::from_str(env, ENDPOINT), &reference, kobo).unwrap();
    let context = claim::context(env, &reference, &claim);
    let id = claim::identifier(env, &parameters, &context);
    let digest = claim::signed_digest(env, &id, &claim).to_array();
    let (sig, recid) = key.sign_prehash_recoverable(&digest).unwrap();
    let mut out = [0u8; 65];
    out[..64].copy_from_slice(&sig.to_bytes());
    out[64] = 27 + recid.to_byte();
    claim.signature = BytesN::from_array(env, &out);
    claim
}

// ---------------------------------------------------------------- tests

#[test]
fn accepts_the_real_reclaim_proof() {
    let s = setup(&[bytes::<20>(RECLAIM_ATTESTOR)]);
    put_receipt(&s, reg::ReceiptSource::Payout(real::PAYOUT), real::KOBO);
    let source = ReceiptSource::Payout(real::PAYOUT);

    let proof = s.proofs.prove_transfer(&source, &real_claim(&s.env));
    assert_eq!(
        proof.transfer_id,
        String::from_str(&s.env, real::TRANSFER_ID)
    );
    assert_eq!(proof.status, String::from_str(&s.env, real::STATUS));
    assert_eq!(proof.amount_kobo, real::KOBO);
    assert_eq!(proof.attestor.to_array(), bytes::<20>(RECLAIM_ATTESTOR));
    assert_eq!(proof.observed_at, real::TIMESTAMP);
    assert_eq!(s.proofs.proof(&source), Some(proof));
    assert_eq!(
        s.proofs.reference(&source),
        String::from_str(&s.env, "pl-po-900001")
    );
}

#[test]
fn the_real_proof_fails_if_any_field_changes() {
    let s = setup(&[bytes::<20>(RECLAIM_ATTESTOR)]);
    let source = ReceiptSource::Payout(real::PAYOUT);
    put_receipt(&s, reg::ReceiptSource::Payout(real::PAYOUT), real::KOBO);
    let env = &s.env;

    let mut c = real_claim(env);
    c.accepted.status = String::from_str(env, "SUCCESS");
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::BadSignature))
    );

    let mut c = real_claim(env);
    c.accepted.transfer_id = String::from_str(
        env,
        "API-TRANSFER-613BB-00000000-0000-0000-0000-000000000000",
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::BadSignature))
    );

    let mut c = real_claim(env);
    c.timestamp_s -= 1;
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::BadSignature))
    );

    // The same proof for another receipt: another reference in the request.
    put_receipt(&s, reg::ReceiptSource::Payout(900_003), real::KOBO);
    assert_eq!(
        s.proofs
            .try_prove_transfer(&ReceiptSource::Payout(900_003), &real_claim(env)),
        Err(Ok(Error::BadSignature))
    );
    assert_eq!(s.proofs.proof(&source), None);
}

#[test]
fn the_amount_must_be_the_receipts() {
    let s = setup(&[bytes::<20>(RECLAIM_ATTESTOR)]);
    let source = ReceiptSource::Payout(real::PAYOUT);
    put_receipt(&s, reg::ReceiptSource::Payout(real::PAYOUT), real::KOBO + 1);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &real_claim(&s.env)),
        Err(Ok(Error::AmountMismatch))
    );
}

#[test]
fn another_attestor_is_refused() {
    let key = SigningKey::from_slice(&[0x11; 32]).unwrap();
    let s = setup(&[bytes::<20>(RECLAIM_ATTESTOR)]);
    let source = ReceiptSource::Payout(5);
    put_receipt(&s, reg::ReceiptSource::Payout(5), 250_050);
    let mut c = real_claim(&s.env);
    c.accepted.amount = String::from_str(&s.env, "2500.5");
    let c = sign(&s.env, &key, &source, 250_050, c);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::BadSignature))
    );
}

#[test]
fn a_listed_attestor_proves_payroll_legs_once() {
    let key = SigningKey::from_slice(&[0x22; 32]).unwrap();
    let s = setup(&[bytes::<20>(RECLAIM_ATTESTOR), eth_address(&key)]);
    let source = ReceiptSource::Payroll(1_797_850_827_991, 3);
    put_receipt(
        &s,
        reg::ReceiptSource::Payroll(1_797_850_827_991, 3),
        483_883,
    );
    let mut c = real_claim(&s.env);
    c.accepted.amount = String::from_str(&s.env, "4838.83");
    let c = sign(&s.env, &key, &source, 483_883, c);

    let proof = s.proofs.prove_transfer(&source, &c);
    assert_eq!(proof.amount_kobo, 483_883);
    assert_eq!(proof.attestor.to_array(), eth_address(&key));
    assert_eq!(
        s.proofs.reference(&source),
        String::from_str(&s.env, "pl-pr-1797850827991-3")
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::ProofExists))
    );
}

#[test]
fn refuses_claims_that_are_not_accepted_transfers() {
    let key = SigningKey::from_slice(&[0x33; 32]).unwrap();
    let s = setup(&[eth_address(&key)]);
    let env = &s.env;
    let source = ReceiptSource::Payout(9);
    put_receipt(&s, reg::ReceiptSource::Payout(9), real::KOBO);

    let mut c = real_claim(env);
    c.code = String::from_str(env, "400");
    let c = sign(env, &key, &source, real::KOBO, c);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::InvalidClaim))
    );

    // A quote inside a field could reach outside its JSON string.
    let mut c = real_claim(env);
    c.accepted.status = String::from_str(env, "PAID\",\"x");
    let c = sign(env, &key, &source, real::KOBO, c);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::InvalidClaim))
    );

    let mut c = real_claim(env);
    c.accepted.amount = String::from_str(env, "1500.");
    let c = sign(env, &key, &source, real::KOBO, c);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &c),
        Err(Ok(Error::InvalidClaim))
    );
}

#[test]
fn checks_the_receipt_and_the_clock() {
    let key = SigningKey::from_slice(&[0x44; 32]).unwrap();
    let s = setup(&[eth_address(&key)]);
    let env = &s.env;

    let missing = ReceiptSource::Payout(404);
    let c = sign(env, &key, &missing, real::KOBO, real_claim(env));
    assert_eq!(
        s.proofs.try_prove_transfer(&missing, &c),
        Err(Ok(Error::ReceiptNotFound))
    );

    let usdc_only = ReceiptSource::Payout(10);
    put_receipt(&s, reg::ReceiptSource::Payout(10), 0);
    let c = sign(env, &key, &usdc_only, real::KOBO, real_claim(env));
    assert_eq!(
        s.proofs.try_prove_transfer(&usdc_only, &c),
        Err(Ok(Error::NoNairaLeg))
    );

    let early = ReceiptSource::Payout(11);
    put_receipt(&s, reg::ReceiptSource::Payout(11), real::KOBO);
    let mut c = real_claim(env);
    c.timestamp_s = real::TIMESTAMP + 60 + 301;
    let c = sign(env, &key, &early, real::KOBO, c);
    assert_eq!(
        s.proofs.try_prove_transfer(&early, &c),
        Err(Ok(Error::ClaimFromFuture))
    );
}

#[test]
fn constructor_refuses_bad_config() {
    let env = Env::default();
    let registry = env.register(MockRegistry, ());
    let none: Vec<BytesN<20>> = Vec::new(&env);
    let one = Vec::from_array(&env, [BytesN::from_array(&env, &[1; 20])]);
    for (attestors, endpoint) in [
        (none, ENDPOINT),
        (one.clone(), "http://sandbox.nomba.com/v2/transfers/bank"),
        (one, "https://sandbox.nomba.com/v2/transfers/bank?x=\"y\""),
    ] {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(
                BankProofContract,
                (
                    registry.clone(),
                    attestors.clone(),
                    String::from_str(&env, endpoint),
                ),
            )
        }));
        assert!(result.is_err(), "{endpoint} should be refused");
    }
}

#[test]
fn writes_naira_like_javascript() {
    let env = Env::default();
    for (kobo, text) in [
        (150_000, "1500"),
        (150_050, "1500.5"),
        (150_005, "1500.05"),
        (1, "0.01"),
        (483_883, "4838.83"),
    ] {
        let mut out = soroban_sdk::Bytes::new(&env);
        claim::push_naira(&mut out, kobo).unwrap();
        let mut expected = soroban_sdk::Bytes::new(&env);
        claim::push(&mut expected, text);
        assert_eq!(out, expected);
        assert_eq!(claim::parse_naira(&String::from_str(&env, text)), Ok(kobo));
    }
    assert_eq!(
        claim::parse_naira(&String::from_str(&env, "1.234")),
        Err(Error::InvalidClaim)
    );
    assert_eq!(
        claim::parse_naira(&String::from_str(&env, "")),
        Err(Error::InvalidClaim)
    );
    assert_eq!(
        claim::parse_naira(&String::from_str(&env, "1e3")),
        Err(Error::InvalidClaim)
    );
}

// ------------------------------------------------- final and failed statuses

fn claim_with(env: &Env, amount: &str, status: &str, timestamp: u64) -> TransferClaim {
    let mut c = real_claim(env);
    c.accepted.amount = String::from_str(env, amount);
    c.accepted.status = String::from_str(env, status);
    c.timestamp_s = timestamp;
    c
}

#[test]
fn a_pending_proof_is_replaced_once_by_a_final_one() {
    let key = SigningKey::from_slice(&[0x55; 32]).unwrap();
    let s = setup(&[eth_address(&key)]);
    let env = &s.env;
    let source = ReceiptSource::Payout(21);
    put_receipt(&s, reg::ReceiptSource::Payout(21), real::KOBO);
    let t = real::TIMESTAMP;

    let pending = sign(
        env,
        &key,
        &source,
        real::KOBO,
        claim_with(env, "1500", "PENDING_BILLING", t),
    );
    s.proofs.prove_transfer(&source, &pending);
    assert!(!s.proofs.is_final(&source));
    assert_eq!(s.proofs.final_transfer_id(&source), None);

    // Another pending claim can't replace it.
    let again = sign(
        env,
        &key,
        &source,
        real::KOBO,
        claim_with(env, "1500", "PENDING_BILLING", t + 5),
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &again),
        Err(Ok(Error::ProofExists))
    );

    // A final claim about another transfer, or one seen no later, is refused.
    let mut other = claim_with(env, "1500", "SUCCESS", t + 10);
    other.accepted.transfer_id = String::from_str(env, "API-TRANSFER-613BB-other");
    let other = sign(env, &key, &source, real::KOBO, other);
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &other),
        Err(Ok(Error::TransferMismatch))
    );
    let stale = sign(
        env,
        &key,
        &source,
        real::KOBO,
        claim_with(env, "1500", "SUCCESS", t),
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &stale),
        Err(Ok(Error::TransferMismatch))
    );

    let done = sign(
        env,
        &key,
        &source,
        real::KOBO,
        claim_with(env, "1500", "SUCCESS", t + 10),
    );
    let proof = s.proofs.prove_transfer(&source, &done);
    assert_eq!(proof.status, String::from_str(env, "SUCCESS"));
    assert!(s.proofs.is_final(&source));
    assert_eq!(
        s.proofs.final_transfer_id(&source),
        Some(String::from_str(env, real::TRANSFER_ID))
    );

    // A final proof is never replaced.
    let later = sign(
        env,
        &key,
        &source,
        real::KOBO,
        claim_with(env, "1500", "SUCCESS", t + 20),
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&source, &later),
        Err(Ok(Error::ProofExists))
    );
}

#[test]
fn failed_transfers_and_refunded_receipts_are_not_proved() {
    let key = SigningKey::from_slice(&[0x66; 32]).unwrap();
    let s = setup(&[eth_address(&key)]);
    let env = &s.env;
    let source = ReceiptSource::Payout(31);
    put_receipt(&s, reg::ReceiptSource::Payout(31), real::KOBO);
    for status in [
        "REFUND",
        "REVERSED_BY_VENDOR",
        "CANCELLED",
        "PAYMENT_FAILED",
    ] {
        let c = sign(
            env,
            &key,
            &source,
            real::KOBO,
            claim_with(env, "1500", status, real::TIMESTAMP),
        );
        assert_eq!(
            s.proofs.try_prove_transfer(&source, &c),
            Err(Ok(Error::TransferFailed))
        );
    }

    let refunded = ReceiptSource::Payout(32);
    let mut r = receipt(env, reg::ReceiptSource::Payout(32), real::KOBO);
    r.status = reg::ReceiptStatus::Refunded;
    MockRegistryClient::new(env, &s.registry).put(&r);
    let c = sign(
        env,
        &key,
        &refunded,
        real::KOBO,
        claim_with(env, "1500", "SUCCESS", real::TIMESTAMP),
    );
    assert_eq!(
        s.proofs.try_prove_transfer(&refunded, &c),
        Err(Ok(Error::ReceiptRefunded))
    );
    assert!(!s.proofs.is_final(&refunded));
}

// ------------------------------------- with the real registry requiring proofs

const NOW: u64 = 1_800_000_000;
const USDC: i128 = 10_000_000;
/// 1600 naira per US dollar, 7 decimals.
const CBN: i128 = 16_000_000_000;
const ONE: i128 = 100_000_000_000_000;

fn feed(env: &Env, code: &str, price: i128) -> Address {
    use payline_rate_feed::{Asset, RateFeed, RateFeedClient};
    let asset = Asset::Other(Symbol::new(env, code));
    let id = env.register(
        RateFeed,
        (
            Address::generate(env),
            Asset::Other(Symbol::new(env, "USD")),
            vec![env, asset.clone()],
            14u32,
            300u32,
        ),
    );
    RateFeedClient::new(env, &id).set_price(&asset, &price, &NOW);
    id
}

#[test]
fn a_registry_that_requires_proofs_pays_only_after_a_final_one() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let treasury = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(1_000 * USDC));
    let guard = reg::RateGuard {
        ngn: reg::OracleFeed {
            contract: feed(&env, "NGN", ONE * 10_000_000 / CBN),
            asset: reg::OracleAsset::Other(Symbol::new(&env, "NGN")),
            max_age: 3_600,
        },
        usdc: reg::OracleFeed {
            contract: feed(&env, "USDC", ONE),
            asset: reg::OracleAsset::Other(Symbol::new(&env, "USDC")),
            max_age: 3_600,
        },
        max_reference_drift_bps: 200,
        max_executed_gap_bps: 300,
    };
    let registry_id = env.register(
        reg::PaylineRegistry,
        (
            Address::generate(&env),
            treasury,
            sac.address(),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            50u32,
            guard,
        ),
    );
    let registry = reg::PaylineRegistryClient::new(&env, &registry_id);
    let key = SigningKey::from_slice(&[0x77; 32]).unwrap();
    let proofs_id = env.register(
        BankProofContract,
        (
            registry_id.clone(),
            Vec::from_array(&env, [BytesN::from_array(&env, &eth_address(&key))]),
            String::from_str(&env, ENDPOINT),
        ),
    );
    let proofs = BankProofContractClient::new(&env, &proofs_id);
    registry.set_bank_proof(&proofs_id);

    // 100 USDC at 1584 naira per USD: 158,400 naira.
    let kobo = 15_840_000;
    registry.record_payout(&reg::PayoutRecord {
        payout_id: 41,
        bank_ref: BytesN::from_array(&env, &[7; 32]),
        usdc_paid: 100 * USDC,
        ngn_out: kobo,
        reference_rate: CBN,
        reference_date: 20_261_221,
        fee_usdc: USDC / 2,
        quote_id: String::from_str(&env, "qt_41"),
        deposit_tx: BytesN::from_array(&env, &[41; 32]),
    });
    let source = ReceiptSource::Payout(41);
    let reg_source = reg::ReceiptSource::Payout(41);
    let transfer = String::from_str(&env, real::TRANSFER_ID);
    assert_eq!(
        registry.try_mark_bank_paid(&reg_source, &transfer),
        Err(Ok(reg::Error::BankProofMissing))
    );

    // Accepted but not settled: still not paid.
    let pending = sign(
        &env,
        &key,
        &source,
        kobo,
        claim_with(&env, "158400", "PENDING_BILLING", NOW - 60),
    );
    proofs.prove_transfer(&source, &pending);
    assert_eq!(
        registry.try_mark_bank_paid(&reg_source, &transfer),
        Err(Ok(reg::Error::BankProofMissing))
    );
    assert_eq!(registry.reserves().open_receipts, 1);

    let done = sign(
        &env,
        &key,
        &source,
        kobo,
        claim_with(&env, "158400", "SUCCESS", NOW - 30),
    );
    proofs.prove_transfer(&source, &done);
    // The bank reference must be the proved transfer.
    assert_eq!(
        registry.try_mark_bank_paid(&reg_source, &String::from_str(&env, "API-TRANSFER-other")),
        Err(Ok(reg::Error::BankProofMissing))
    );
    registry.mark_bank_paid(&reg_source, &transfer);
    assert_eq!(
        registry.receipt(&reg_source).status,
        reg::ReceiptStatus::Paid
    );
    assert_eq!(registry.reserves().open_receipts, 0);
}
