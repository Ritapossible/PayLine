//! Rolling-window spending limit for the PayLine treasury account.
//!
//! The treasury installs this on the rule that covers the USDC token, so
//! every `transfer` out of the treasury counts against one budget per
//! window, whichever signer approved it and whether it came straight from a
//! signer or from inside `run_payroll`. Any other token call (`approve`,
//! `burn` and so on) is refused under that rule.
//!
//! This is a treasury-level cap. It is not a per-employee or per-month
//! payout cap.
//!
//! The logic is OpenZeppelin's `stellar_accounts::policies::spending_limit`
//! (MIT). One deployment serves every treasury; each account keeps its own
//! limit, window and history here.
#![no_std]

use soroban_sdk::{auth::Context, contract, contractimpl, Address, Env, Vec};
use stellar_accounts::{
    policies::{spending_limit, Policy},
    smart_account::{ContextRule, Signer},
};

#[contract]
pub struct SpendingLimitPolicy;

#[contractimpl]
impl Policy for SpendingLimitPolicy {
    type AccountParams = spending_limit::SpendingLimitAccountParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        spending_limit::enforce(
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
        spending_limit::install(e, &install_params, &context_rule, &smart_account)
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        spending_limit::uninstall(e, &context_rule, &smart_account)
    }
}

#[contractimpl]
impl SpendingLimitPolicy {
    /// The account's limit, window and what it has spent in the window.
    pub fn get_spending_limit_data(
        e: Env,
        context_rule_id: u32,
        smart_account: Address,
    ) -> spending_limit::SpendingLimitData {
        spending_limit::get_spending_limit_data(&e, context_rule_id, &smart_account)
    }

    /// Change the limit. Needs the smart account's own authorization, which
    /// the PayLine treasury only gives from its owner-passkey rule.
    pub fn set_spending_limit(
        e: Env,
        spending_limit: i128,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        spending_limit::set_spending_limit(&e, spending_limit, &context_rule, &smart_account)
    }
}
