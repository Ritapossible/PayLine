use soroban_sdk::{
    auth::{Context, CustomAccountInterface},
    contract, contractclient, contracterror, contractimpl, contracttype,
    crypto::Hash,
    panic_with_error, vec, Address, BytesN, Env, IntoVal, Map, String, Val, Vec,
};
use stellar_accounts::{
    policies::{
        simple_threshold::SimpleThresholdAccountParams,
        spending_limit::{SpendingLimitAccountParams, SpendingLimitData},
    },
    smart_account::{
        self, AuthDigestPreimage, AuthPayload, ContextRule, ContextRuleType, Signer, SmartAccount,
        SmartAccountError,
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
    }

    /// Adds a server-held key that may run payroll and send USDC, within the
    /// spending limit. Only the owner passkey can do this.
    pub fn add_api_key(e: &Env, key: Signer) {
        e.current_contract_address().require_auth();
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
}

fn config(e: &Env) -> TreasuryConfig {
    e.storage()
        .instance()
        .get(&DataKey::Config)
        .unwrap_or_else(|| panic_with_error!(e, TreasuryError::NotConfigured))
}

#[contractimpl]
impl CustomAccountInterface for TreasuryAccount {
    type Error = SmartAccountError;
    type Signature = AuthPayload;

    /// Checks every signature against the rule the client picked for each
    /// call, then runs that rule's policies (the threshold on payroll, the
    /// spending limit on USDC).
    fn __check_auth(
        e: Env,
        signature_payload: Hash<32>,
        signatures: AuthPayload,
        auth_contexts: Vec<Context>,
    ) -> Result<(), Self::Error> {
        smart_account::do_check_auth(&e, &signature_payload, &signatures, &auth_contexts)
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
