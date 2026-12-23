use soroban_sdk::{contracterror, contracttype, Address, BytesN, String, Symbol, U256};

/// Fixed settings, set once in the constructor. There is no function that changes them.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// The operator: may once require bank proofs (`set_bank_proof`). It has no
    /// say over payees, destinations or payroll.
    pub admin: Address,
    /// The USDC Stellar Asset Contract.
    pub token: Address,
    /// Receives the USDC for naira legs and pays the banks.
    pub anchor: Address,
    /// Payline's settler: records single-payout receipts and bank outcomes.
    pub settler: Address,
    /// Receives Payline's fee.
    pub fee_to: Address,
    /// Payline's fee in basis points of the gross amount, charged on top.
    pub fee_bps: u32,
    /// Every naira rate is checked against the oracle cross rate (naira per USDC,
    /// from two SEP-40 feeds) before a receipt is written.
    pub rate_guard: RateGuard,
}

/// SEP-40 asset, as oracles such as Reflector name it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OracleAsset {
    Stellar(Address),
    Other(Symbol),
}

/// One SEP-40 price feed and how old its price may be.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleFeed {
    pub contract: Address,
    /// The asset whose price in US dollars this feed gives.
    pub asset: OracleAsset,
    /// A price older than this (seconds, by ledger time) is refused.
    pub max_age: u64,
}

/// The check every naira rate passes. The oracle rate is naira per USDC:
/// USDC's price in USD divided by the naira's price in USD.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RateGuard {
    /// The naira's price in US dollars (SEP-40, base USD).
    pub ngn: OracleFeed,
    /// USDC's price in US dollars (SEP-40, base USD), for example Reflector.
    pub usdc: OracleFeed,
    /// Largest gap allowed between the CBN reference rate and the oracle rate, either way.
    pub max_reference_drift_bps: u32,
    /// Largest gap allowed between a quote's executed rate and the oracle rate, either way.
    pub max_executed_gap_bps: u32,
}

/// The oracle rate as the contract read it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleRate {
    /// Naira per USDC with 7 decimals.
    pub rate: i128,
    pub ngn_timestamp: u64,
    pub usdc_timestamp: u64,
}

/// What the anchor owes on naira legs not yet confirmed by the bank, against
/// the USDC it holds. Anyone can read it; every number comes from the chain.
///
/// This is a lower-bound sanity check, not segregated reserves: `held_usdc` is
/// the anchor account's whole USDC balance, which can include money that is
/// not for these receipts, and a receipt stops being owed when the settler
/// marks it paid or refunded (with a bank proof, when the registry requires
/// one: `set_bank_proof`).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserves {
    pub anchor: Address,
    /// The anchor account's USDC balance right now.
    pub held_usdc: i128,
    /// USDC received for naira legs whose receipts are still `Settled`.
    pub owed_usdc: i128,
    /// Naira (kobo) promised on those receipts.
    pub owed_kobo: i128,
    /// Number of those receipts.
    pub open_receipts: u32,
    /// `held_usdc >= owed_usdc`: the anchor's whole USDC balance is at least
    /// what it received for open naira legs. It does not show that this USDC
    /// is set aside for them.
    pub covered: bool,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum PayeeKind {
    Human = 0,
    Agent = 1,
}

/// Where a payee's money goes. Only the payee's owner can set it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Destination {
    /// Share paid as naira, in basis points (7000 = 70%). The rest is paid as USDC.
    pub naira_bps: u32,
    /// Receives the USDC share.
    pub usdc_wallet: Address,
    /// HMAC-SHA-256 of the bank code and account number under Payline's
    /// `BANK_REF_SECRET`. The account number is never on chain, and without the
    /// secret the hash can't be matched to an account.
    pub bank_ref: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payee {
    pub id: u32,
    /// The business that invited this payee and pays them. Only it can run
    /// payroll for them, remove them or invite them back. It can't change
    /// where their pay goes.
    pub employer: Address,
    /// The person or company that controls this payee's destination.
    pub owner: Address,
    pub kind: PayeeKind,
    /// The agent's own address, for agent payees. It has no authority over the destination.
    pub agent: Option<Address>,
    /// False until the owner accepts the invite with a destination.
    pub accepted: bool,
    pub active: bool,
}

/// One payee's line in a payroll call, built by the engine from a preview.
/// `expected_*` must match the payee's current destination (split, bank and
/// USDC wallet), so a change made after the preview makes the call fail
/// instead of paying on stale terms.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayrollLeg {
    pub payee_id: u32,
    pub gross_usdc: i128,
    pub expected_naira_bps: u32,
    pub expected_bank_ref: BytesN<32>,
    /// The USDC wallet the preview showed. Checked even when the leg is all
    /// naira, so any change to the destination after the preview stops the run.
    pub expected_usdc_wallet: Address,
    /// Naira (kobo) the anchor committed to deliver for this leg's naira share.
    pub ngn_out: i128,
    /// The anchor's SEP-38 quote id for this leg (empty when there is no naira share).
    pub quote_id: String,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ReceiptStatus {
    /// USDC settled on Stellar; the bank transfer has not been confirmed.
    Settled = 0,
    /// The bank confirmed the naira transfer.
    Paid = 1,
    /// The bank transfer failed and the USDC was returned to the payee.
    Refunded = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReceiptSource {
    Payroll(u64, u32),
    Payout(u64),
}

/// An append-only record of one payment. Rates are naira per US dollar with 7 decimals.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub source: ReceiptSource,
    pub usdc_wallet: Option<Address>,
    pub bank_ref: Option<BytesN<32>>,
    pub gross_usdc: i128,
    pub usdc_leg: i128,
    pub naira_leg_usdc: i128,
    pub ngn_out: i128,
    pub executed_rate: i128,
    pub reference_rate: i128,
    /// CBN publication date as YYYYMMDD.
    pub reference_date: u32,
    pub gap_bps: i32,
    /// The oracle's naira per USDC (7 decimals) when the receipt was written; 0 without a naira leg.
    pub oracle_rate: i128,
    pub fee_usdc: i128,
    pub quote_id: String,
    pub status: ReceiptStatus,
    /// The bank's transfer reference, set once by the settler.
    pub bank_reference: Option<String>,
    /// The Stellar transaction that returned the USDC, when the bank transfer failed.
    pub refund_tx: Option<BytesN<32>>,
    pub ledger: u32,
}

/// A single payout settled outside a payroll run (API, dashboard or x402).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutRecord {
    pub payout_id: u64,
    pub bank_ref: BytesN<32>,
    pub usdc_paid: i128,
    pub ngn_out: i128,
    pub reference_rate: i128,
    pub reference_date: u32,
    pub fee_usdc: i128,
    pub quote_id: String,
    /// Hash of the Stellar transaction that delivered the USDC.
    pub deposit_tx: BytesN<32>,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    InvalidBps = 1,
    InvalidAmount = 2,
    PayeeNotFound = 3,
    PayeeInactive = 4,
    PayeeNotAccepted = 5,
    AlreadyAccepted = 6,
    DestinationChanged = 7,
    TooManyLegs = 8,
    EmptyRun = 9,
    DuplicatePayee = 10,
    RunExists = 11,
    PayoutExists = 12,
    ReceiptNotFound = 13,
    ReceiptFinal = 14,
    InvalidRate = 15,
    MissingQuote = 16,
    Overflow = 17,
    InvalidPayee = 18,
    /// The treasury holds less USDC than the run pays out, fee included.
    InsufficientBalance = 19,
    /// Only a paid receipt can be committed for private proofs: its amounts and outcome are final.
    ReceiptNotPaid = 20,
    /// The receipt is already in the private-receipt tree.
    AlreadyCommitted = 21,
    /// The private-receipt tree is full.
    TreeFull = 22,
    /// A value is not a valid field element or is outside the circuit's bounds.
    InvalidField = 23,
    /// An oracle gave no price, or a price that makes no sense.
    OracleUnavailable = 24,
    /// An oracle's price is older than its feed's `max_age`.
    OracleStale = 25,
    /// The CBN reference rate is further from the oracle rate than `max_reference_drift_bps`.
    ReferenceOffOracle = 26,
    /// A quote's executed rate is further from the oracle rate than `max_executed_gap_bps`.
    RateOffOracle = 27,
    /// An oracle's price is dated more than a few minutes after the ledger.
    OracleFromFuture = 28,
    /// The deposit transaction hash is all zeros: every payout receipt names the transaction that funded it.
    MissingDeposit = 29,
    /// The registry requires a final bank proof before `mark_bank_paid`, and
    /// there is none for this receipt with this bank reference.
    BankProofMissing = 30,
    /// The bank-proof contract is already set; it can't change.
    BankProofAlreadySet = 31,
    /// That bank-proof contract checks receipts of another registry.
    BankProofWrongRegistry = 32,
    /// Only a removed payee (accepted, then removed) can be invited back.
    PayeeNotRemoved = 33,
    /// `reference_date` is not a plausible YYYYMMDD date.
    InvalidDate = 34,
    /// A payroll leg names a payee of another employer.
    NotEmployer = 35,
}

/// A Groth16 proof over BN254, in the host's encoding: G1 is be(x) || be(y);
/// G2 is be(x.c1) || be(x.c0) || be(y.c1) || be(y.c0).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptProof {
    pub a: BytesN<64>,
    pub b: BytesN<128>,
    pub c: BytesN<64>,
}

/// What a private-receipt proof claims about one paid receipt it does not name.
/// Rates are naira per USD with 7 decimals, `ngn_*` is kobo, fees are USDC units.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptClaim {
    /// A root of the private-receipt tree that this contract produced.
    pub root: U256,
    pub rate_min: i128,
    pub rate_max: i128,
    /// CBN publication date as YYYYMMDD, exactly.
    pub reference_date: u32,
    /// The receipt's gap to the CBN rate is at most this (positive = fewer naira).
    pub max_gap_bps: i32,
    pub max_fee_usdc: i128,
    pub ngn_min: i128,
    pub ngn_max: i128,
    /// Chosen by whoever checks the proof (for example a hash of their request),
    /// so a proof made for one checker cannot be replayed to another.
    pub context: U256,
    /// Poseidon(leaf, secret): the same for every proof about one receipt, and
    /// unlinkable to the receipt without the secret.
    pub receipt_tag: U256,
}
