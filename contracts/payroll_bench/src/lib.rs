//! Benchmark contract for sizing `run_payroll`. **Benchmark only: never
//! deploy it beyond testnet, and never authorize it from a real treasury.**
//!
//! It does similar storage and token work per payee as the real payroll call:
//! one USDC transfer to the payee's wallet and one receipt write, plus a
//! single aggregated transfer of all naira legs to the anchor. It holds no
//! funds and has no admin; it exists only to measure resource use on testnet.
//!
//! It has none of the registry's protections: whoever calls `run` chooses the
//! token, the wallets and the amounts, and the USDC moves out of any
//! `treasury` that authorizes the call. It also does less than the real call
//! (no payee or destination reads, no oracle, a smaller receipt, no fee leg),
//! so its numbers are not the registry's: the real 50-leg budget is
//! measured in `payline_registry/src/test_budget.rs`.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, token, Address, Env, Vec,
};

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Leg {
    pub wallet: Address,
    pub usdc_leg: i128,
    pub naira_leg_usdc: i128,
    pub ngn_out: i128,
}

/// Same shape and size as the production receipt.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Receipt {
    pub run_id: u64,
    pub payee_index: u32,
    pub wallet: Address,
    pub usdc_leg: i128,
    pub naira_leg_usdc: i128,
    pub ngn_out: i128,
    pub executed_rate: i128,
    pub reference_rate: i128,
    pub reference_date: u32,
    pub gap_bps: i32,
    pub fee: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Receipt(u64, u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum BenchError {
    NegativeAmount = 1,
    ReceiptExists = 2,
}

#[contract]
pub struct PayrollBench;

#[contractimpl]
impl PayrollBench {
    pub fn run(
        env: Env,
        token: Address,
        treasury: Address,
        anchor: Address,
        run_id: u64,
        reference_rate: i128,
        legs: Vec<Leg>,
    ) -> u32 {
        treasury.require_auth();
        let usdc = token::Client::new(&env, &token);
        let mut naira_total: i128 = 0;

        for (index, leg) in legs.iter().enumerate() {
            if leg.usdc_leg < 0 || leg.naira_leg_usdc < 0 || leg.ngn_out < 0 {
                panic_with_error!(&env, BenchError::NegativeAmount);
            }
            let index = index as u32;
            let key = DataKey::Receipt(run_id, index);
            if env.storage().persistent().has(&key) {
                panic_with_error!(&env, BenchError::ReceiptExists);
            }
            if leg.usdc_leg > 0 {
                usdc.transfer(&treasury, &leg.wallet, &leg.usdc_leg);
            }
            naira_total += leg.naira_leg_usdc;
            let executed_rate = if leg.naira_leg_usdc > 0 {
                // naira per USD, 7-decimal fixed point: kobo * 10^7 * 10^7 / (usdc * 100)
                leg.ngn_out * 1_000_000_000_000 / leg.naira_leg_usdc
            } else {
                0
            };
            let gap_bps = if reference_rate > 0 {
                ((reference_rate - executed_rate) * 10_000 / reference_rate) as i32
            } else {
                0
            };
            env.storage().persistent().set(
                &key,
                &Receipt {
                    run_id,
                    payee_index: index,
                    wallet: leg.wallet.clone(),
                    usdc_leg: leg.usdc_leg,
                    naira_leg_usdc: leg.naira_leg_usdc,
                    ngn_out: leg.ngn_out,
                    executed_rate,
                    reference_rate,
                    reference_date: 20_261_214,
                    gap_bps,
                    fee: 0,
                },
            );
        }

        if naira_total > 0 {
            usdc.transfer(&treasury, &anchor, &naira_total);
        }
        legs.len()
    }
}

#[cfg(test)]
mod test;
