use soroban_sdk::{contracterror, contracttype, Address, BytesN, String};

/// Fixed settings, set once in the constructor. There is no function that changes them.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Manages payees: invites and removals. Cannot change any destination.
    pub admin: Address,
    /// Holds the employer's USDC and signs payroll runs.
    pub treasury: Address,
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
    /// SHA-256 of the bank code and account number. The account number is never on-chain.
    pub bank_ref: BytesN<32>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payee {
    pub id: u32,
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
/// `expected_*` must match the payee's current destination, so a change made
/// after the preview makes the call fail instead of paying on stale terms.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayrollLeg {
    pub payee_id: u32,
    pub gross_usdc: i128,
    pub expected_naira_bps: u32,
    pub expected_bank_ref: BytesN<32>,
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
}
