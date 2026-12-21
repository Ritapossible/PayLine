//! # PayLine treasury account
//!
//! A Soroban smart account that can stand in as the payroll treasury of a
//! `payline_registry` deployment. It is owned by a passkey, and every USDC
//! transfer out of it counts against one rolling spending limit.
//!
//! ## What the limit covers, and what it does not
//!
//! The limit is a **treasury-level cap**: a ceiling on how much USDC can
//! leave this account in a window of ledgers, whichever signer approved it.
//! It is **not** a per-employee cap and **not** a monthly payout budget per
//! payee. Those would be a separate feature in the registry.
//!
//! ## Rules
//!
//! The account is built from OpenZeppelin's `stellar_accounts` smart account
//! (MIT). It sets up exactly three context rules and no `Default` rule, so a
//! call that matches none of them is refused:
//!
//! | Rule        | Applies to calls on      | Who can sign                    | Policy                 |
//! |-------------|--------------------------|---------------------------------|------------------------|
//! | owner admin | this account             | owner passkey only              | none (all must sign)   |
//! | payroll     | the PayLine registry     | owner passkey or any API key    | threshold, 1 signer    |
//! | usdc out    | the USDC token contract  | owner passkey or any API key    | spending limit         |
//!
//! `run_payroll` needs the treasury's authorization for the registry call and
//! for each USDC `transfer` it makes from the treasury. The first is covered
//! by the payroll rule and every transfer by the usdc out rule, so a payroll
//! run that would take the treasury over its limit fails as a whole, with no
//! partial payment.
//!
//! An API key ("balance mode") is a server-held Ed25519 key that can run
//! payroll on its own, but only within the limit, and **only payroll**: when
//! the owner passkey has not signed, `__check_auth` refuses any auth entry
//! that is not a `run_payroll` call on the configured registry followed by
//! the USDC transfers that call makes (`TreasuryError::PayrollOnly`). So a
//! leaked API key can't send USDC to an address of its choosing; payroll
//! only pays destinations that each payee's owner set. Only the owner passkey
//! can add or remove API keys, change the limit or change the rules, and only
//! the owner passkey can send USDC directly.
//!
//! ## Recovery
//!
//! The owner passkey may name a guardian (`set_guardian`). The guardian can
//! start replacing a lost owner passkey (`start_recovery`), which can finish
//! only after `RECOVERY_DELAY_LEDGERS` (48 hours), and which the owner passkey
//! can cancel until then (`cancel_recovery`). The guardian can't spend, and
//! the rules, policies and limit stay as they were.
#![no_std]

mod contract;

#[cfg(test)]
mod test;

pub use contract::*;
