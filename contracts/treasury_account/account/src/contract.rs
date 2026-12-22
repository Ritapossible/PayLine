use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, symbol_short, vec, Address, BytesN, Env, Error, IntoVal, Map, String, Symbol,
    Val, Vec,
};
use stellar_accounts::{
    policies::{
        simple_threshold::SimpleThresholdAccountParams,
        spending_limit::{SpendingLimitAccountParams, SpendingLimitData},
    },
    smart_account::{
        self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, Signer, SmartAccount,
    },
};

/// What the account was set up with, and the IDs of its three rules.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct TreasuryConfig {
    /// The owner passkey (an external signer on the passkey verifier).
    pub owner: Signer,
    /// The PayLine registry this treasury pays payroll through.
    pub registry: Address,
    /// The USDC token contract the spending limit watches.
    pub usdc: Address,
    pub threshold_policy: Address,
    pub spending_policy: Address,
    pub admin_rule: u32,
    pub payroll_rule: u32,
    pub usdc_rule: u32,
}

#[contracttype]
enum DataKey {
    Config,
    /// The account that may start an owner recovery, if the owner set one.
    Guardian,
    /// A recovery the guardian started and the owner has not cancelled.
    Recovery,
}

/// About 7 days of 5-second ledgers. Every spend and every owner call
/// renews the account's instance (its config and code) once below half. A
/// 30-day renewal cost about 107 XLM on testnet in December 2026, because it
/// renews the code too; 7 days costs a quarter of that, and a lapsed wallet is
/// archived and can be restored, never lost.
const INSTANCE_TTL: u32 = 120_960;

/// How long a recovery waits before it can finish: 48 hours of 5-second
/// ledgers. The owner passkey can cancel it at any time before then.
pub const RECOVERY_DELAY_LEDGERS: u32 = 34_560;

/// A replacement of the owner passkey that the guardian started.
#[contracttype]
#[derive(Clone, Debug, PartialEq)]
pub struct PendingRecovery {
    pub new_owner: Signer,
    /// The first ledger at which `finish_recovery` may run.
    pub ready_at: u32,
}

#[contractevent(topics = ["recovery_started"])]
pub struct RecoveryStarted {
    pub guardian: Address,
    pub ready_at: u32,
}

#[contractevent(topics = ["recovery_cancelled"])]
pub struct RecoveryCancelled {
    pub ready_at: u32,
}

#[contractevent(topics = ["owner_replaced"])]
pub struct OwnerReplaced {
    pub guardian: Address,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum TreasuryError {
    /// The limit must be above zero and the window at least one ledger.
    InvalidLimit = 4100,
    /// The registry, the USDC token and this account must all differ.
    InvalidTargets = 4101,
    /// The owner passkey can't also be added as an API key.
    OwnerCannotBeApiKey = 4102,
    /// That signer isn't an API key on this account.
    NotAnApiKey = 4103,
    /// The account has no saved setup (can't happen after the constructor).
    NotConfigured = 4104,
    /// API keys may only authorize a `run_payroll` call on the configured
    /// registry and the USDC transfers that call makes. A bare transfer, or
    /// any other call, needs the owner passkey.
    PayrollOnly = 4105,
    /// The guardian can't be this account, the registry or the USDC token.
    InvalidGuardian = 4106,
    /// There is no guardian, so no recovery can start.
    NoGuardian = 4107,
    /// A recovery is already pending.
    RecoveryPending = 4108,
    /// There is no pending recovery.
    NoRecovery = 4109,
    /// The recovery's 48-hour wait has not passed.
    RecoveryNotReady = 4110,
    /// The new owner is the current owner or one of the API keys.
    InvalidNewOwner = 4111,
}

/// The two spending-limit calls this account makes. They match
/// `payline-spending-limit-policy`.
#[contractclient(name = "SpendingPolicyClient")]
pub trait SpendingPolicyInterface {
    fn set_spending_limit(
        e: Env,
        spending_limit: i128,
        context_rule: ContextRule,
        smart_account: Address,
    );
    fn get_spending_limit_data(
        e: Env,
        context_rule_id: u32,
        smart_account: Address,
    ) -> SpendingLimitData;
}

#[contract]
pub struct TreasuryAccount;

#[contractimpl]
impl TreasuryAccount {
    /// Sets up the three rules. See the crate docs for what each allows.
    ///
    /// * `owner` - the owner passkey, as `Signer::External(passkey_verifier,
    ///   public_key ++ credential_id)`.
    /// * `registry` - the PayLine registry contract.
    /// * `usdc` - the USDC token contract (its Stellar Asset Contract).
    /// * `threshold_policy`, `spending_policy` - the deployed policy
    ///   contracts.
    /// * `limit` - how much USDC (in stroops, 7 decimals) may leave in each
    ///   window of `period_ledgers` ledgers. About 17,280 ledgers is a day.
    pub fn __constructor(
        e: &Env,
        owner: Signer,
        registry: Address,
        usdc: Address,
        threshold_policy: Address,
        spending_policy: Address,
        limit: SpendingLimitAccountParams,
    ) {
        if limit.spending_limit <= 0 || limit.period_ledgers == 0 {
            panic_with_error!(e, TreasuryError::InvalidLimit)
        }
        let me = e.current_contract_address();
        if registry == usdc || registry == me || usdc == me {
            panic_with_error!(e, TreasuryError::InvalidTargets)
        }

        let owners = vec![e, owner.clone()];

        let admin = smart_account::add_context_rule(
            e,
            &ContextRuleType::CallContract(me),
            &String::from_str(e, "owner admin"),
            None,
            &owners,
            &Map::new(e),
        );

        let mut payroll_policies: Map<Address, Val> = Map::new(e);
        payroll_policies.set(
            threshold_policy.clone(),
            SimpleThresholdAccountParams { threshold: 1 }.into_val(e),
        );
        let payroll = smart_account::add_context_rule(
            e,
            &ContextRuleType::CallContract(registry.clone()),
            &String::from_str(e, "payroll"),
            None,
            &owners,
            &payroll_policies,
        );

        let mut usdc_policies: Map<Address, Val> = Map::new(e);
        usdc_policies.set(spending_policy.clone(), limit.into_val(e));
        let usdc_out = smart_account::add_context_rule(
            e,
            &ContextRuleType::CallContract(usdc.clone()),
            &String::from_str(e, "usdc out (capped)"),
            None,
            &owners,
            &usdc_policies,
        );

        e.storage().instance().set(
            &DataKey::Config,
            &TreasuryConfig {
                owner,
                registry,
                usdc,
                threshold_policy,
                spending_policy,
                admin_rule: admin.id,
                payroll_rule: payroll.id,
                usdc_rule: usdc_out.id,
            },
        );
        bump_instance(e);
    }

    /// Adds a server-held key that may run payroll and send USDC, within the
    /// spending limit. Only the owner passkey can do this.
    pub fn add_api_key(e: &Env, key: Signer) {
        e.current_contract_address().require_auth();
        bump_instance(e);
        let cfg = config(e);
        if key == cfg.owner {
            panic_with_error!(e, TreasuryError::OwnerCannotBeApiKey)
        }
        smart_account::add_signer(e, cfg.payroll_rule, &key);
        smart_account::add_signer(e, cfg.usdc_rule, &key);
    }

    /// Removes an API key from both rules. Only the owner passkey can do this.
    pub fn remove_api_key(e: &Env, key: Signer) {
        e.current_contract_address().require_auth();
        bump_instance(e);
        let cfg = config(e);
        if key == cfg.owner {
            panic_with_error!(e, TreasuryError::NotAnApiKey)
        }
        let rule = smart_account::get_context_rule(e, cfg.usdc_rule);
        if !rule.signers.contains(&key) {
            panic_with_error!(e, TreasuryError::NotAnApiKey)
        }
        let id = smart_account::get_signer_id(e, &key);
        smart_account::remove_signer(e, cfg.payroll_rule, id);
        smart_account::remove_signer(e, cfg.usdc_rule, id);
    }

    /// Changes how much USDC may leave in each window. Only the owner passkey
    /// can do this. What was already spent in the current window still
    /// counts.
    pub fn set_treasury_limit(e: &Env, spending_limit: i128) {
        e.current_contract_address().require_auth();
        bump_instance(e);
        if spending_limit <= 0 {
            panic_with_error!(e, TreasuryError::InvalidLimit)
        }
        let cfg = config(e);
        let rule = smart_account::get_context_rule(e, cfg.usdc_rule);
        SpendingPolicyClient::new(e, &cfg.spending_policy).set_spending_limit(
            &spending_limit,
            &rule,
            &e.current_contract_address(),
        );
    }

    pub fn treasury_config(e: &Env) -> TreasuryConfig {
        config(e)
    }

    /// The limit, the window and what was spent in it.
    pub fn treasury_limit(e: &Env) -> SpendingLimitData {
        let cfg = config(e);
        SpendingPolicyClient::new(e, &cfg.spending_policy)
            .get_spending_limit_data(&cfg.usdc_rule, &e.current_contract_address())
    }

    /// The API keys that can currently sign for payroll.
    pub fn api_keys(e: &Env) -> Vec<Signer> {
        let cfg = config(e);
        let mut keys = Vec::new(e);
        for signer in smart_account::get_context_rule(e, cfg.usdc_rule)
            .signers
            .iter()
        {
            if signer != cfg.owner {
                keys.push_back(signer);
            }
        }
        keys
    }

    // ------------------------------------------------------------- recovery

    /// Sets (or, with `None`, removes) the guardian: an account that may
    /// start replacing a lost owner passkey. Only the owner passkey can do
    /// this. Removing the guardian also cancels a pending recovery.
    ///
    /// The guardian can never spend, add API keys or change the limit. It
    /// can only start a recovery, which waits `RECOVERY_DELAY_LEDGERS`
    /// (48 hours) and which the owner passkey can cancel in that time.
    pub fn set_guardian(e: &Env, guardian: Option<Address>) {
        e.current_contract_address().require_auth();
        bump_instance(e);
        let cfg = config(e);
        match &guardian {
            Some(g) => {
                if *g == e.current_contract_address() || *g == cfg.registry || *g == cfg.usdc {
                    panic_with_error!(e, TreasuryError::InvalidGuardian)
                }
                e.storage().instance().set(&DataKey::Guardian, g);
            }
            None => {
                e.storage().instance().remove(&DataKey::Guardian);
                e.storage().instance().remove(&DataKey::Recovery);
            }
        }
    }

    pub fn guardian(e: &Env) -> Option<Address> {
        e.storage().instance().get(&DataKey::Guardian)
    }

    /// The guardian starts replacing the owner passkey with `new_owner`.
    /// Nothing changes until `finish_recovery`, 48 hours later at the
    /// earliest; the owner passkey can cancel it until then.
    pub fn start_recovery(e: &Env, new_owner: Signer) {
        let guardian: Address = e
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .unwrap_or_else(|| panic_with_error!(e, TreasuryError::NoGuardian));
        guardian.require_auth();
        bump_instance(e);
        if e.storage().instance().has(&DataKey::Recovery) {
            panic_with_error!(e, TreasuryError::RecoveryPending)
        }
        check_new_owner(e, &config(e), &new_owner);
        let ready_at = e.ledger().sequence().saturating_add(RECOVERY_DELAY_LEDGERS);
        e.storage().instance().set(
            &DataKey::Recovery,
            &PendingRecovery {
                new_owner,
                ready_at,
            },
        );
        RecoveryStarted { guardian, ready_at }.publish(e);
    }

    /// The owner passkey cancels a pending recovery.
    pub fn cancel_recovery(e: &Env) {
        e.current_contract_address().require_auth();
        bump_instance(e);
        let pending = pending_recovery(e);
        e.storage().instance().remove(&DataKey::Recovery);
        RecoveryCancelled {
            ready_at: pending.ready_at,
        }
        .publish(e);
    }

    /// Finishes a recovery once its wait has passed: the new owner passkey
    /// replaces the old one on all three rules. The rules, the policies and
    /// the spending limit stay exactly as they were. Only the guardian can
    /// finish it, so a recovery the guardian no longer wants can lapse.
    pub fn finish_recovery(e: &Env) {
        let guardian: Address = e
            .storage()
            .instance()
            .get(&DataKey::Guardian)
            .unwrap_or_else(|| panic_with_error!(e, TreasuryError::NoGuardian));
        guardian.require_auth();
        bump_instance(e);
        let pending = pending_recovery(e);
        if e.ledger().sequence() < pending.ready_at {
            panic_with_error!(e, TreasuryError::RecoveryNotReady)
        }
        let mut cfg = config(e);
        // An API key may have been added since the recovery started.
        check_new_owner(e, &cfg, &pending.new_owner);
        let old_id = smart_account::get_signer_id(e, &cfg.owner);
        for rule in [cfg.admin_rule, cfg.payroll_rule, cfg.usdc_rule] {
            smart_account::add_signer(e, rule, &pending.new_owner);
            smart_account::remove_signer(e, rule, old_id);
        }
        cfg.owner = pending.new_owner;
        e.storage().instance().set(&DataKey::Config, &cfg);
        e.storage().instance().remove(&DataKey::Recovery);
        OwnerReplaced { guardian }.publish(e);
    }

    /// The pending recovery, if any.
    pub fn recovery(e: &Env) -> Option<PendingRecovery> {
        e.storage().instance().get(&DataKey::Recovery)
    }
}

fn pending_recovery(e: &Env) -> PendingRecovery {
    e.storage()
        .instance()
        .get(&DataKey::Recovery)
        .unwrap_or_else(|| panic_with_error!(e, TreasuryError::NoRecovery))
}

fn check_new_owner(e: &Env, cfg: &TreasuryConfig, new_owner: &Signer) {
    let api_keys = smart_account::get_context_rule(e, cfg.usdc_rule).signers;
    if *new_owner == cfg.owner || api_keys.contains(new_owner) {
        panic_with_error!(e, TreasuryError::InvalidNewOwner)
    }
}

fn bump_instance(e: &Env) {
    let extend_to = INSTANCE_TTL.min(e.storage().max_ttl());
    e.storage().instance().extend_ttl(extend_to / 2, extend_to);
}

/// When the owner passkey has not signed, the only thing the account
/// authorizes is a `run_payroll` call on the configured registry and the
/// USDC transfers it makes. The host lists an auth entry's contexts root
/// first, so the first context must be that call and every other one a USDC
/// `transfer`. A transfer authorized on its own (its own auth entry, so its
/// own `__check_auth`) is refused: an API key can't send USDC anywhere but
/// through payroll, whose destinations only each payee's owner can set.
fn check_payroll_only(e: &Env, cfg: &TreasuryConfig, contexts: &Vec<Context>) -> Result<(), Error> {
    let refuse = Err(TreasuryError::PayrollOnly.into());
    if contexts.is_empty() {
        return refuse;
    }
    let run_payroll = Symbol::new(e, "run_payroll");
    let transfer = symbol_short!("transfer");
    for (i, context) in contexts.iter().enumerate() {
        let Context::Contract(call) = context else {
            return refuse;
        };
        let allowed = if i == 0 {
            call.contract == cfg.registry && call.fn_name == run_payroll
        } else {
            call.contract == cfg.usdc && call.fn_name == transfer
        };
        if !allowed {
            return refuse;
        }
    }
    Ok(())
}

fn config(e: &Env) -> TreasuryConfig {
    e.storage()
        .instance()
        .get(&DataKey::Config)
        .unwrap_or_else(|| panic_with_error!(e, TreasuryError::NotConfigured))
}

#[contractimpl]
impl CustomAccountInterface for TreasuryAccount {
    type Error = Error;
    type Signature = AuthPayload;

    /// Without the owner passkey, first checks that the entry only runs
    /// payroll (`check_payroll_only`). Then checks every signature against
    /// the rule the client picked for each call and runs that rule's
    /// policies (the threshold on payroll, the spending limit on USDC).
    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        let cfg = config(&e);
        bump_instance(&e);
        // `do_check_auth` verifies every signature in the map, so the owner
        // is only counted when the owner passkey really signed.
        if !signatures.signers.contains_key(cfg.owner.clone()) {
            check_payroll_only(&e, &cfg, &auth_contexts)?;
        }
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
            .map_err(Into::into)
    }
}

// The standard rule and signer management calls from OpenZeppelin. Every one
// that changes something needs this account's own authorization, which only
// the owner admin rule (owner passkey) gives. So the owner passkey can change
// or remove the limit on purpose, in a separate, visible step; an API key
// never can. There is deliberately no `execute` entry point and no upgrade,
// so the only way USDC leaves is a transfer checked by the usdc out rule.
#[contractimpl(contracttrait)]
impl SmartAccount for TreasuryAccount {}
