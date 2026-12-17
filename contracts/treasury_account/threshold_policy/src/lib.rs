//! "Any N of the listed signers" check for the PayLine treasury account.
//!
//! The treasury uses it with N = 1 on its payroll rule, so either the owner's
//! passkey or a registered API key can start `run_payroll`. Money still only
//! leaves through the USDC rule, which carries the spending limit.
//!
//! The logic is OpenZeppelin's `stellar_accounts::policies::simple_threshold`
//! (MIT). One deployment serves every treasury.
#![no_std]

use soroban_sdk::{auth::Context, contract, contractimpl, Address, Env, Vec};
use stellar_accounts::{
    policies::{simple_threshold, Policy},
    smart_account::{ContextRule, Signer},
};

#[contract]
pub struct ThresholdPolicy;

#[contractimpl]
impl Policy for ThresholdPolicy {
    type AccountParams = simple_threshold::SimpleThresholdAccountParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        simple_threshold::enforce(
            e,
            &context,
            &authenticated_signers,
            &context_rule,
            &smart_account,
        )
    }

    fn install(
        e: &Env,
        install_params: Self::AccountParams,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        simple_threshold::install(e, &install_params, &context_rule, &smart_account)
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        simple_threshold::uninstall(e, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl ThresholdPolicy {
    pub fn get_threshold(e: Env, context_rule_id: u32, smart_account: Address) -> u32 {
        simple_threshold::get_threshold(&e, context_rule_id, &smart_account)
    }
}
