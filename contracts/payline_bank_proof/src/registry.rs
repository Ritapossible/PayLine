//! The part of `payline_registry` this contract reads. The types mirror the
//! registry's exactly (same names, fields and order), so they decode the same
//! values; `test.rs` checks that against the real registry.

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env, String};

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ReceiptStatus {
    Settled = 0,
    Paid = 1,
    Refunded = 2,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ReceiptSource {
    Payroll(u64, u32),
    Payout(u64),
}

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
    pub reference_date: u32,
    pub gap_bps: i32,
    pub oracle_rate: i128,
    pub fee_usdc: i128,
    pub quote_id: String,
    pub status: ReceiptStatus,
    pub bank_reference: Option<String>,
    pub refund_tx: Option<BytesN<32>>,
    pub ledger: u32,
}

#[allow(dead_code)]
#[contractclient(name = "RegistryClient")]
pub trait Registry {
    fn receipt(env: Env, source: ReceiptSource) -> Receipt;
}
