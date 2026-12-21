//! End-to-end tests with real signatures.
//!
//! Every call that moves money goes through the Soroban host's own auth
//! checks (`set_auths`), so `__check_auth`, the passkey and Ed25519
//! verifiers and both policies run exactly as they would on chain. The
//! registry here is a small stand-in with the same auth shape as
//! `payline_registry::run_payroll`: the treasury authorizes the call, then
//! the registry makes one USDC `transfer` from the treasury per leg.
extern crate std;

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signer as _, SigningKey as EdKey};
use p256::ecdsa::{Signature as P256Sig, SigningKey as P256Key};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contractimpl, map,
    testutils::{Address as _, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec,
    xdr::{
        Hash as XdrHash, HashIdPreimage, HashIdPreimageSorobanAuthorization, InvokeContractArgs,
        Limits, ScVal, SorobanAddressCredentials, SorobanAuthorizationEntry,
        SorobanAuthorizedFunction, SorobanAuthorizedInvocation, SorobanCredentials, ToXdr, VecM,
        WriteXdr,
    },
    Address, Bytes, BytesN, Env, Error, IntoVal, Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::{
    policies::spending_limit::SpendingLimitAccountParams,
    smart_account::{AuthDigestPreimage, AuthPayload, ContextRuleType, Signer},
    verifiers::webauthn::WebAuthnSigData,
};

use crate::{TreasuryAccount, TreasuryAccountClient};

const USDC: i128 = 10_000_000; // 1 USDC in stroops (7 decimals)
const DAY: u32 = 17_280;
const LIMIT: i128 = 100 * USDC;

// ---------------------------------------------------------------- stand-ins

#[contract]
struct MockRegistry;

#[contractimpl]
impl MockRegistry {
    pub fn run_payroll(e: Env, treasury: Address, usdc: Address, legs: Vec<(Address, i128)>) {
        treasury.require_auth();
        let token = TokenClient::new(&e, &usdc);
        for (to, amount) in legs.iter() {
            token.transfer(&treasury, &to, &amount);
        }
    }
}

// ------------------------------------------------------------------ signers

enum Key {
    Passkey(P256Key),
    Api(EdKey),
}

impl Key {
    fn passkey(seed: u8) -> Self {
        Key::Passkey(P256Key::from_slice(&[seed; 32]).unwrap())
    }

    fn api(seed: u8) -> Self {
        Key::Api(EdKey::from_bytes(&[seed; 32]))
    }

    fn signer(&self, t: &T) -> Signer {
        match self {
            Key::Passkey(k) => {
                let point = k.verifying_key().to_encoded_point(false);
                let mut key_data = Bytes::from_slice(&t.e, point.as_bytes());
                // A credential ID rides along after the key, as in the browser.
                key_data.extend_from_slice(b"credential-id-1");
                Signer::External(t.passkey_verifier.clone(), key_data)
            }
            Key::Api(k) => Signer::External(
                t.ed25519_verifier.clone(),
                Bytes::from_slice(&t.e, k.verifying_key().as_bytes()),
            ),
        }
    }

    /// Signs the account digest the way the client would.
    fn sign(&self, e: &Env, digest: &BytesN<32>) -> Bytes {
        let digest = digest.to_array();
        match self {
            Key::Api(k) => Bytes::from_slice(e, &k.sign(&digest).to_bytes()),
            Key::Passkey(k) => {
                let client_data = std::format!(
                    r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://payline.test","crossOrigin":false}}"#,
                    URL_SAFE_NO_PAD.encode(digest)
                );
                webauthn_sig(e, k, &auth_data(0x05), client_data.as_bytes())
            }
        }
    }
}

/// rpIdHash, flags, sign count.
fn auth_data(flags: u8) -> std::vec::Vec<u8> {
    let mut data = std::vec![7u8; 32];
    data.push(flags);
    data.extend_from_slice(&[0, 0, 0, 1]);
    data
}

fn webauthn_sig(e: &Env, k: &P256Key, auth_data: &[u8], client_data: &[u8]) -> Bytes {
    use sha2::{Digest, Sha256};
    let mut message = auth_data.to_vec();
    message.extend_from_slice(&Sha256::digest(client_data));
    let sig: P256Sig = k.sign(&message);
    let sig = sig.normalize_s().unwrap_or(sig);
    let mut raw = [0u8; 64];
    raw.copy_from_slice(&sig.to_bytes());
    WebAuthnSigData {
        signature: BytesN::from_array(e, &raw),
        authenticator_data: Bytes::from_slice(e, auth_data),
        client_data: Bytes::from_slice(e, client_data),
    }
    .to_xdr(e)
}

// -------------------------------------------------------------------- setup

struct T {
    e: Env,
    account: Address,
    registry: Address,
    usdc: Address,
    passkey_verifier: Address,
    ed25519_verifier: Address,
    threshold_policy: Address,
    spending_policy: Address,
    nonce: i64,
}

fn owner() -> Key {
    Key::passkey(11)
}

impl T {
    fn new() -> Self {
        let e = Env::default();
        e.ledger().set_sequence_number(1_000);
        let usdc_admin = Address::generate(&e);
        let usdc = e.register_stellar_asset_contract_v2(usdc_admin).address();
        let registry = e.register(MockRegistry, ());
        let passkey_verifier = e.register(payline_webauthn_verifier::PasskeyVerifier, ());
        let ed25519_verifier = e.register(payline_ed25519_verifier::Ed25519Verifier, ());
        let threshold_policy = e.register(payline_threshold_policy::ThresholdPolicy, ());
        let spending_policy = e.register(payline_spending_limit_policy::SpendingLimitPolicy, ());
        let mut t = T {
            e,
            account: registry.clone(), // replaced just below
            registry,
            usdc,
            passkey_verifier,
            ed25519_verifier,
            threshold_policy,
            spending_policy,
            nonce: 0,
        };
        let owner = owner().signer(&t);
        t.account = t.e.register(
            TreasuryAccount,
            (
                owner,
                t.registry.clone(),
                t.usdc.clone(),
                t.threshold_policy.clone(),
                t.spending_policy.clone(),
                SpendingLimitAccountParams {
                    spending_limit: LIMIT,
                    period_ledgers: DAY,
                },
            ),
        );
        t.e.mock_all_auths();
        StellarAssetClient::new(&t.e, &t.usdc).mint(&t.account, &(1_000 * USDC));
        t
    }

    fn client(&self) -> TreasuryAccountClient<'_> {
        TreasuryAccountClient::new(&self.e, &self.account)
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.e, &self.usdc).balance(who)
    }

    fn rules(&self) -> (u32, u32, u32) {
        let c = self.client().treasury_config();
        (c.admin_rule, c.payroll_rule, c.usdc_rule)
    }

    /// The digest every external signer signs for this entry.
    fn digest(
        &self,
        invocation: &SorobanAuthorizedInvocation,
        expiration: u32,
        rule_ids: &Vec<u32>,
    ) -> BytesN<32> {
        let e = &self.e;
        let payload = HashIdPreimage::SorobanAuthorization(HashIdPreimageSorobanAuthorization {
            network_id: XdrHash(e.ledger().get().network_id),
            nonce: self.nonce,
            signature_expiration_ledger: expiration,
            invocation: invocation.clone(),
        });
        let payload_xdr = payload.to_xdr(Limits::none()).unwrap();
        AuthDigestPreimage {
            account: self.account.clone(),
            signature_payload: e
                .crypto()
                .sha256(&Bytes::from_slice(e, &payload_xdr))
                .to_bytes(),
            context_rule_ids: rule_ids.clone(),
        }
        .digest(e)
    }

    /// Installs one signed auth entry for the treasury, so the next call is
    /// checked for real.
    fn install(&self, invocation: SorobanAuthorizedInvocation, expiration: u32, auth: AuthPayload) {
        let e = &self.e;
        e.set_auths(&[SorobanAuthorizationEntry {
            credentials: SorobanCredentials::Address(SorobanAddressCredentials {
                address: (&self.account).into(),
                nonce: self.nonce,
                signature_expiration_ledger: expiration,
                signature: scval(e, auth),
            }),
            root_invocation: invocation,
        }]);
    }

    fn authorize(
        &mut self,
        invocation: SorobanAuthorizedInvocation,
        rule_ids: &[u32],
        keys: &[&Key],
    ) {
        self.nonce += 1;
        let expiration = self.e.ledger().sequence() + 100;
        let rule_ids = Vec::from_slice(&self.e, rule_ids);
        let digest = self.digest(&invocation, expiration, &rule_ids);
        let mut signers = map![&self.e];
        for key in keys {
            signers.set(key.signer(self), key.sign(&self.e, &digest));
        }
        self.install(
            invocation,
            expiration,
            AuthPayload {
                signers,
                context_rule_ids: rule_ids,
            },
        );
    }

    /// The invocation tree `run_payroll` produces for these legs.
    fn payroll_invocation(&self, legs: &Vec<(Address, i128)>) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        let subs: std::vec::Vec<_> = legs
            .iter()
            .map(|(to, amount)| self.transfer_invocation(&to, amount))
            .collect();
        invocation(
            &self.registry,
            "run_payroll",
            std::vec![
                scval(e, self.account.clone()),
                scval(e, self.usdc.clone()),
                scval(e, legs.clone())
            ],
            subs,
        )
    }

    fn transfer_invocation(&self, to: &Address, amount: i128) -> SorobanAuthorizedInvocation {
        let e = &self.e;
        invocation(
            &self.usdc,
            "transfer",
            std::vec![
                scval(e, self.account.clone()),
                scval(e, to.clone()),
                scval(e, amount)
            ],
            std::vec![],
        )
    }

    fn self_invocation(
        &self,
        name: &str,
        args: std::vec::Vec<ScVal>,
    ) -> SorobanAuthorizedInvocation {
        invocation(&self.account, name, args, std::vec![])
    }

    fn legs(&self, amounts: &[i128]) -> Vec<(Address, i128)> {
        let mut legs = Vec::new(&self.e);
        for amount in amounts {
            legs.push_back((Address::generate(&self.e), *amount));
        }
        legs
    }

    fn payroll_rule_ids(&self, legs: &Vec<(Address, i128)>) -> std::vec::Vec<u32> {
        let (_, payroll, usdc) = self.rules();
        let mut ids = std::vec![payroll];
        ids.extend(core::iter::repeat_n(usdc, legs.len() as usize));
        ids
    }

    fn try_payroll(&self, legs: &Vec<(Address, i128)>) -> bool {
        MockRegistryClient::new(&self.e, &self.registry)
            .try_run_payroll(&self.account, &self.usdc, legs)
            .is_ok()
    }

    /// Runs payroll signed by `key`. Returns whether it went through.
    fn run_payroll(&mut self, key: &Key, legs: &Vec<(Address, i128)>) -> bool {
        let ids = self.payroll_rule_ids(legs);
        let inv = self.payroll_invocation(legs);
        self.authorize(inv, &ids, &[key]);
        self.try_payroll(legs)
    }

    fn add_api_key(&mut self, api: &Key) {
        let (admin, _, _) = self.rules();
        let signer = api.signer(self);
        let inv = self.self_invocation("add_api_key", std::vec![scval(&self.e, signer.clone())]);
        self.authorize(inv, &[admin], &[&owner()]);
        self.client().add_api_key(&signer);
    }

    /// A passkey signature whose authenticator flags or challenge the test
    /// controls.
    fn odd_passkey_run(
        &mut self,
        legs: &Vec<(Address, i128)>,
        flags: u8,
        wrong_challenge: bool,
    ) -> bool {
        self.nonce += 1;
        let expiration = self.e.ledger().sequence() + 100;
        let rule_ids = Vec::from_slice(&self.e, &self.payroll_rule_ids(legs));
        let inv = self.payroll_invocation(legs);
        let digest = self.digest(&inv, expiration, &rule_ids);
        let challenge = if wrong_challenge {
            [9u8; 32]
        } else {
            digest.to_array()
        };
        let client_data = std::format!(
            r#"{{"type":"webauthn.get","challenge":"{}","origin":"https://payline.test"}}"#,
            URL_SAFE_NO_PAD.encode(challenge)
        );
        let Key::Passkey(k) = owner() else {
            unreachable!()
        };
        let sig = webauthn_sig(&self.e, &k, &auth_data(flags), client_data.as_bytes());
        let signers = map![&self.e, (owner().signer(self), sig)];
        self.install(
            inv,
            expiration,
            AuthPayload {
                signers,
                context_rule_ids: rule_ids,
            },
        );
        self.try_payroll(legs)
    }
}

fn scval<V: IntoVal<Env, Val>>(e: &Env, v: V) -> ScVal {
    ScVal::try_from_val(e, &v.into_val(e)).unwrap()
}

fn invocation(
    contract: &Address,
    name: &str,
    args: std::vec::Vec<ScVal>,
    subs: std::vec::Vec<SorobanAuthorizedInvocation>,
) -> SorobanAuthorizedInvocation {
    SorobanAuthorizedInvocation {
        function: SorobanAuthorizedFunction::ContractFn(InvokeContractArgs {
            contract_address: contract.into(),
            function_name: name.try_into().unwrap(),
            args: args.try_into().unwrap(),
        }),
        sub_invocations: VecM::try_from(subs).unwrap(),
    }
}

// -------------------------------------------------------------------- tests

#[test]
fn sets_up_three_rules_and_no_default_rule() {
    let t = T::new();
    let c = t.client();
    assert_eq!(c.get_context_rules_count(), 3);
    let cfg = c.treasury_config();
    let types = [
        c.get_context_rule(&cfg.admin_rule).context_type,
        c.get_context_rule(&cfg.payroll_rule).context_type,
        c.get_context_rule(&cfg.usdc_rule).context_type,
    ];
    assert_eq!(types[0], ContextRuleType::CallContract(t.account.clone()));
    assert_eq!(types[1], ContextRuleType::CallContract(t.registry.clone()));
    assert_eq!(types[2], ContextRuleType::CallContract(t.usdc.clone()));
    assert!(!types.contains(&ContextRuleType::Default));
    let limit = c.treasury_limit();
    assert_eq!(
        (
            limit.spending_limit,
            limit.period_ledgers,
            limit.cached_total_spent
        ),
        (LIMIT, DAY, 0)
    );
    assert_eq!(c.api_keys().len(), 0);
}

fn deploy(t: &T, registry: &Address, usdc: &Address, limit: i128, period: u32) -> Address {
    t.e.register(
        TreasuryAccount,
        (
            owner().signer(t),
            registry.clone(),
            usdc.clone(),
            t.threshold_policy.clone(),
            t.spending_policy.clone(),
            SpendingLimitAccountParams {
                spending_limit: limit,
                period_ledgers: period,
            },
        ),
    )
}

#[test]
#[should_panic(expected = "Error(Contract, #4100)")]
fn refuses_a_zero_limit() {
    let t = T::new();
    deploy(&t, &t.registry, &t.usdc, 0, DAY);
}

#[test]
#[should_panic(expected = "Error(Contract, #4100)")]
fn refuses_a_zero_window() {
    let t = T::new();
    deploy(&t, &t.registry, &t.usdc, LIMIT, 0);
}

#[test]
#[should_panic(expected = "Error(Contract, #4101)")]
fn refuses_the_token_as_registry() {
    let t = T::new();
    deploy(&t, &t.usdc, &t.usdc, LIMIT, DAY);
}

#[test]
fn owner_passkey_runs_payroll_within_the_limit() {
    let mut t = T::new();
    let legs = t.legs(&[40 * USDC, 30 * USDC]);
    assert!(t.run_payroll(&owner(), &legs));
    assert_eq!(t.balance(&legs.get(0).unwrap().0), 40 * USDC);
    assert_eq!(t.balance(&legs.get(1).unwrap().0), 30 * USDC);
    assert_eq!(t.balance(&t.account), 930 * USDC);
    assert_eq!(t.client().treasury_limit().cached_total_spent, 70 * USDC);
}

#[test]
fn a_run_over_the_limit_fails_as_a_whole() {
    let mut t = T::new();
    let legs = t.legs(&[60 * USDC, 50 * USDC]); // 110 > 100
    assert!(!t.run_payroll(&owner(), &legs));
    assert_eq!(t.balance(&legs.get(0).unwrap().0), 0);
    assert_eq!(t.balance(&t.account), 1_000 * USDC);
    assert_eq!(t.client().treasury_limit().cached_total_spent, 0);
}

#[test]
fn the_limit_spans_runs_and_resets_after_the_window() {
    let mut t = T::new();
    let first = t.legs(&[80 * USDC]);
    assert!(t.run_payroll(&owner(), &first));
    let second = t.legs(&[30 * USDC]);
    assert!(
        !t.run_payroll(&owner(), &second),
        "80 + 30 is over the 100 limit"
    );
    let exact = t.legs(&[20 * USDC]);
    assert!(
        t.run_payroll(&owner(), &exact),
        "80 + 20 is exactly the limit"
    );

    t.e.ledger().set_sequence_number(1_000 + DAY + 1);
    let later = t.legs(&[90 * USDC]);
    assert!(
        t.run_payroll(&owner(), &later),
        "the window has rolled over"
    );
}

#[test]
fn api_key_runs_payroll_but_only_within_the_limit() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    assert_eq!(t.client().api_keys(), vec![&t.e, api.signer(&t)]);

    let legs = t.legs(&[50 * USDC]);
    assert!(t.run_payroll(&api, &legs));
    let more = t.legs(&[51 * USDC]);
    assert!(!t.run_payroll(&api, &more));
    assert_eq!(t.balance(&t.account), 950 * USDC);
}

#[test]
fn owner_and_api_key_share_one_budget() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let a = t.legs(&[60 * USDC]);
    assert!(t.run_payroll(&api, &a));
    let b = t.legs(&[60 * USDC]);
    assert!(
        !t.run_payroll(&owner(), &b),
        "the owner's spend counts against the same cap"
    );
}

#[test]
fn an_api_key_cannot_send_usdc_outside_payroll() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let (_, _, usdc_rule) = t.rules();
    let to = Address::generate(&t.e);

    // A bare transfer signed by an API key is refused, even within the limit.
    let inv = t.transfer_invocation(&to, 10 * USDC);
    t.authorize(inv, &[usdc_rule], &[&api]);
    let res = TokenClient::new(&t.e, &t.usdc).try_transfer(&t.account, &to, &(10 * USDC));
    assert!(res.is_err(), "an API key sent USDC outside payroll");
    assert_eq!(t.balance(&to), 0);
    assert_eq!(t.client().treasury_limit().cached_total_spent, 0);

    // Payroll with the same key still works.
    let legs = t.legs(&[10 * USDC]);
    assert!(t.run_payroll(&api, &legs));
}

#[test]
fn the_owner_can_transfer_directly_within_the_same_limit() {
    let mut t = T::new();
    let (_, _, usdc_rule) = t.rules();
    let to = Address::generate(&t.e);

    let inv = t.transfer_invocation(&to, 70 * USDC);
    t.authorize(inv, &[usdc_rule], &[&owner()]);
    TokenClient::new(&t.e, &t.usdc).transfer(&t.account, &to, &(70 * USDC));

    let inv = t.transfer_invocation(&to, 31 * USDC);
    t.authorize(inv, &[usdc_rule], &[&owner()]);
    let over = TokenClient::new(&t.e, &t.usdc).try_transfer(&t.account, &to, &(31 * USDC));
    assert!(over.is_err());
    assert_eq!(t.balance(&to), 70 * USDC);
}

#[test]
fn a_signed_payroll_entry_cannot_be_used_for_a_transfer_outside_the_run() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let thief = Address::generate(&t.e);
    // The API key signs a payroll tree whose only transfer goes to the thief,
    // but the transfer is then made on its own, not by the registry.
    let legs = vec![&t.e, (thief.clone(), 10 * USDC)];
    let ids = t.payroll_rule_ids(&legs);
    let inv = t.payroll_invocation(&legs);
    t.authorize(inv, &ids, &[&api]);
    let res = TokenClient::new(&t.e, &t.usdc).try_transfer(&t.account, &thief, &(10 * USDC));
    assert!(res.is_err());
    assert_eq!(t.balance(&thief), 0);
}

#[test]
fn api_key_cannot_approve_a_spender() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let (_, _, usdc_rule) = t.rules();
    let spender = Address::generate(&t.e);
    let expiry = t.e.ledger().sequence() + 10;
    let e = &t.e;
    let inv = invocation(
        &t.usdc,
        "approve",
        std::vec![
            scval(e, t.account.clone()),
            scval(e, spender.clone()),
            scval(e, LIMIT * 5),
            scval(e, expiry)
        ],
        std::vec![],
    );
    t.authorize(inv, &[usdc_rule], &[&api]);
    let res =
        TokenClient::new(&t.e, &t.usdc).try_approve(&t.account, &spender, &(LIMIT * 5), &expiry);
    assert!(
        res.is_err(),
        "only transfer is allowed under the capped USDC rule"
    );
}

#[test]
fn api_key_cannot_change_the_limit_or_add_keys() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let (admin, payroll, usdc) = t.rules();

    // The API key isn't on the admin rule.
    let inv = t.self_invocation("set_treasury_limit", std::vec![scval(&t.e, LIMIT * 10)]);
    t.authorize(inv, &[admin], &[&api]);
    assert!(t.client().try_set_treasury_limit(&(LIMIT * 10)).is_err());

    // A rule for another contract doesn't match this call at all.
    for rule in [payroll, usdc] {
        let inv = t.self_invocation("set_treasury_limit", std::vec![scval(&t.e, LIMIT * 10)]);
        t.authorize(inv, &[rule], &[&api]);
        assert!(t.client().try_set_treasury_limit(&(LIMIT * 10)).is_err());
    }

    let other = Key::api(33).signer(&t);
    let inv = t.self_invocation("add_api_key", std::vec![scval(&t.e, other.clone())]);
    t.authorize(inv, &[admin], &[&api]);
    assert!(t.client().try_add_api_key(&other).is_err());
    assert_eq!(t.client().treasury_limit().spending_limit, LIMIT);
}

#[test]
fn owner_passkey_can_raise_the_limit() {
    let mut t = T::new();
    let (admin, _, _) = t.rules();
    let inv = t.self_invocation("set_treasury_limit", std::vec![scval(&t.e, 500 * USDC)]);
    t.authorize(inv, &[admin], &[&owner()]);
    t.client().set_treasury_limit(&(500 * USDC));
    assert_eq!(t.client().treasury_limit().spending_limit, 500 * USDC);

    let legs = t.legs(&[400 * USDC]);
    assert!(t.run_payroll(&owner(), &legs));
}

#[test]
fn the_wrong_rule_for_a_transfer_is_refused() {
    let mut t = T::new();
    let (_, payroll, _) = t.rules();
    let legs = t.legs(&[10 * USDC]);
    // Claims the payroll rule (no spending limit) for the USDC transfer too.
    let inv = t.payroll_invocation(&legs);
    t.authorize(inv, &[payroll, payroll], &[&owner()]);
    assert!(!t.try_payroll(&legs));
    assert_eq!(t.balance(&t.account), 1_000 * USDC);
}

#[test]
fn removed_api_key_can_no_longer_pay() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let (admin, _, _) = t.rules();
    let signer = api.signer(&t);
    let inv = t.self_invocation("remove_api_key", std::vec![scval(&t.e, signer.clone())]);
    t.authorize(inv, &[admin], &[&owner()]);
    t.client().remove_api_key(&signer);
    assert_eq!(t.client().api_keys().len(), 0);

    let legs = t.legs(&[USDC]);
    assert!(!t.run_payroll(&api, &legs));
}

#[test]
fn an_unknown_key_or_another_passkey_cannot_pay() {
    let mut t = T::new();
    let legs = t.legs(&[USDC]);
    assert!(!t.run_payroll(&Key::api(44), &legs));
    assert!(!t.run_payroll(&Key::passkey(12), &legs));
    assert_eq!(t.balance(&t.account), 1_000 * USDC);
}

#[test]
fn a_passkey_signature_for_another_challenge_is_refused() {
    let mut t = T::new();
    let legs = t.legs(&[5 * USDC]);
    assert!(
        t.odd_passkey_run(&legs, 0x05, false),
        "control: a proper signature passes"
    );
    let legs = t.legs(&[5 * USDC]);
    assert!(!t.odd_passkey_run(&legs, 0x05, true));
}

#[test]
fn a_passkey_without_user_verification_is_refused() {
    let mut t = T::new();
    let legs = t.legs(&[5 * USDC]);
    assert!(
        !t.odd_passkey_run(&legs, 0x01, false),
        "user present but not verified"
    );
}

// ------------------------------------------- why a call is refused, exactly
//
// The host reports any failed `__check_auth` as a generic auth error, so
// these call `__check_auth` directly to pin down which check refused.

fn transfer_context(t: &T, fn_name: &str, amount: i128) -> Context {
    let e = &t.e;
    let to = Address::generate(e);
    Context::Contract(ContractContext {
        contract: t.usdc.clone(),
        fn_name: Symbol::new(e, fn_name),
        args: (t.account.clone(), to, amount).into_val(e),
    })
}

fn payroll_context(t: &T) -> Context {
    let e = &t.e;
    Context::Contract(ContractContext {
        contract: t.registry.clone(),
        fn_name: Symbol::new(e, "run_payroll"),
        args: Vec::new(e),
    })
}

fn refusal(t: &T, contexts: std::vec::Vec<Context>, rule_ids: &[u32], key: &Key) -> Option<Error> {
    let e = &t.e;
    let payload = BytesN::from_array(e, &[1u8; 32]);
    let rule_ids = Vec::from_slice(e, rule_ids);
    let digest = AuthDigestPreimage {
        account: t.account.clone(),
        signature_payload: payload.clone(),
        context_rule_ids: rule_ids.clone(),
    }
    .digest(e);
    let signers = map![e, (key.signer(t), key.sign(e, &digest))];
    let auth = AuthPayload {
        signers,
        context_rule_ids: rule_ids,
    };
    let mut ctx = Vec::new(e);
    for c in contexts {
        ctx.push_back(c);
    }
    match e.try_invoke_contract_check_auth::<Error>(&t.account, &payload, auth.into_val(e), &ctx) {
        Ok(()) => None,
        Err(Ok(err)) => Some(err),
        Err(Err(invoke)) => panic!("unexpected invoke error {invoke:?}"),
    }
}

fn code(n: u32) -> Option<Error> {
    Some(Error::from_contract_error(n))
}

#[test]
fn refusal_reasons_are_the_expected_ones() {
    let mut t = T::new();
    let api = Key::api(22);
    t.add_api_key(&api);
    let (admin, payroll, usdc) = t.rules();

    // Within the limit: accepted.
    let ok = std::vec![
        payroll_context(&t),
        transfer_context(&t, "transfer", 40 * USDC)
    ];
    assert_eq!(refusal(&t, ok, &[payroll, usdc], &api), None);

    // 40 already spent above, so 61 more goes over: SpendingLimitExceeded.
    let over = std::vec![
        payroll_context(&t),
        transfer_context(&t, "transfer", 61 * USDC)
    ];
    assert_eq!(refusal(&t, over, &[payroll, usdc], &api), code(3221));

    // An API key alone: anything but run_payroll and its transfers is
    // PayrollOnly, before any signature or rule is looked at.
    let bare = std::vec![transfer_context(&t, "transfer", USDC)];
    assert_eq!(refusal(&t, bare, &[usdc], &api), code(4105));
    let approve = std::vec![payroll_context(&t), transfer_context(&t, "approve", USDC)];
    assert_eq!(refusal(&t, approve, &[payroll, usdc], &api), code(4105));
    let other_fn = std::vec![Context::Contract(ContractContext {
        contract: t.registry.clone(),
        fn_name: Symbol::new(&t.e, "remove_payee"),
        args: Vec::new(&t.e),
    })];
    assert_eq!(refusal(&t, other_fn, &[payroll], &api), code(4105));
    let payroll_second = std::vec![transfer_context(&t, "transfer", USDC), payroll_context(&t)];
    assert_eq!(
        refusal(&t, payroll_second, &[usdc, payroll], &api),
        code(4105)
    );
    assert_eq!(refusal(&t, std::vec![], &[], &api), code(4105));

    // The owner passkey: anything but transfer under the USDC rule is
    // NotAllowed by the spending policy.
    let approve = std::vec![transfer_context(&t, "approve", USDC)];
    assert_eq!(refusal(&t, approve, &[usdc], &owner()), code(3223));

    // The payroll rule picked for a USDC call: UnvalidatedContext.
    let wrong = std::vec![transfer_context(&t, "transfer", USDC)];
    assert_eq!(refusal(&t, wrong, &[payroll], &owner()), code(3002));

    // An API key alone on the admin rule: refused as PayrollOnly (without
    // that check, the missing owner passkey would make it UnvalidatedContext).
    let admin_call = Context::Contract(ContractContext {
        contract: t.account.clone(),
        fn_name: Symbol::new(&t.e, "set_treasury_limit"),
        args: Vec::new(&t.e),
    });
    assert_eq!(
        refusal(&t, std::vec![admin_call.clone()], &[admin], &api),
        code(4105)
    );

    // A key that is on no rule at all: UnauthorizedSigner.
    let stranger = Key::api(44);
    let pay = std::vec![payroll_context(&t)];
    assert_eq!(refusal(&t, pay, &[payroll], &stranger), code(3016));

    // The owner passkey with a bare transfer: accepted.
    let bare = std::vec![transfer_context(&t, "transfer", USDC)];
    assert_eq!(refusal(&t, bare, &[usdc], &owner()), None);

    // The owner passkey on the admin rule: accepted.
    assert_eq!(refusal(&t, std::vec![admin_call], &[admin], &owner()), None);
}

// ---------------------------------------------------------------- recovery

impl T {
    fn set_guardian(&mut self, guardian: Option<Address>) {
        let (admin, _, _) = self.rules();
        let inv = self.self_invocation("set_guardian", std::vec![scval(&self.e, guardian.clone())]);
        self.authorize(inv, &[admin], &[&owner()]);
        self.client().set_guardian(&guardian);
    }

    fn as_guardian(&self, guardian: &Address, name: &str, args: Vec<Val>) {
        let e = &self.e;
        e.mock_auths(&[MockAuth {
            address: guardian,
            invoke: &MockAuthInvoke {
                contract: &self.account,
                fn_name: name,
                args,
                sub_invokes: &[],
            },
        }]);
    }

    fn start_recovery(&self, guardian: &Address, new_owner: &Signer) -> bool {
        self.as_guardian(
            guardian,
            "start_recovery",
            (new_owner.clone(),).into_val(&self.e),
        );
        self.client().try_start_recovery(new_owner).is_ok()
    }

    fn finish_recovery(&self, guardian: &Address) -> Result<(), Error> {
        self.as_guardian(guardian, "finish_recovery", ().into_val(&self.e));
        match self.client().try_finish_recovery() {
            Ok(_) => Ok(()),
            Err(Ok(err)) => Err(err),
            Err(Err(invoke)) => panic!("unexpected invoke error {invoke:?}"),
        }
    }
}

#[test]
fn a_guardian_replaces_a_lost_owner_passkey_after_48_hours() {
    let mut t = T::new();
    let guardian = Address::generate(&t.e);
    t.set_guardian(Some(guardian.clone()));
    assert_eq!(t.client().guardian(), Some(guardian.clone()));
    let spent = t.legs(&[30 * USDC]);
    assert!(t.run_payroll(&owner(), &spent));

    let new_owner = Key::passkey(13);
    let new_signer = new_owner.signer(&t);
    assert!(t.start_recovery(&guardian, &new_signer));
    let pending = t.client().recovery().unwrap();
    assert_eq!(pending.new_owner, new_signer);
    assert_eq!(pending.ready_at, 1_000 + crate::RECOVERY_DELAY_LEDGERS);

    t.e.ledger()
        .set_sequence_number(1_000 + crate::RECOVERY_DELAY_LEDGERS - 1);
    assert_eq!(
        t.finish_recovery(&guardian),
        Err(Error::from_contract_error(4110))
    );
    t.e.ledger()
        .set_sequence_number(1_000 + crate::RECOVERY_DELAY_LEDGERS);
    assert_eq!(t.finish_recovery(&guardian), Ok(()));
    assert_eq!(t.client().recovery(), None);
    assert_eq!(t.client().treasury_config().owner, new_signer);

    // The new passkey pays, the old one can't, and the limit is unchanged.
    let legs = t.legs(&[USDC]);
    assert!(!t.run_payroll(&owner(), &legs));
    assert!(t.run_payroll(&new_owner, &legs));
    let limit = t.client().treasury_limit();
    assert_eq!(limit.spending_limit, LIMIT);

    // The new passkey is the owner on the admin rule too.
    let (admin, _, _) = t.rules();
    let inv = t.self_invocation("set_treasury_limit", std::vec![scval(&t.e, 200 * USDC)]);
    t.authorize(inv, &[admin], &[&new_owner]);
    t.client().set_treasury_limit(&(200 * USDC));
    assert_eq!(t.client().treasury_limit().spending_limit, 200 * USDC);
}

#[test]
fn the_owner_can_cancel_a_recovery() {
    let mut t = T::new();
    let guardian = Address::generate(&t.e);
    t.set_guardian(Some(guardian.clone()));
    let new_signer = Key::passkey(13).signer(&t);
    assert!(t.start_recovery(&guardian, &new_signer));
    assert!(
        !t.start_recovery(&guardian, &new_signer),
        "one recovery at a time"
    );

    let (admin, _, _) = t.rules();
    let inv = t.self_invocation("cancel_recovery", std::vec![]);
    t.authorize(inv, &[admin], &[&owner()]);
    t.client().cancel_recovery();
    assert_eq!(t.client().recovery(), None);

    t.e.ledger()
        .set_sequence_number(1_000 + crate::RECOVERY_DELAY_LEDGERS);
    assert_eq!(
        t.finish_recovery(&guardian),
        Err(Error::from_contract_error(4109))
    );
    assert_eq!(t.client().treasury_config().owner, owner().signer(&t));
}

#[test]
fn only_the_guardian_starts_a_recovery_and_only_the_owner_sets_one() {
    let mut t = T::new();
    let new_signer = Key::passkey(13).signer(&t);
    let stranger = Address::generate(&t.e);
    assert!(
        !t.start_recovery(&stranger, &new_signer),
        "no guardian is set"
    );

    let guardian = Address::generate(&t.e);
    t.set_guardian(Some(guardian.clone()));
    assert!(!t.start_recovery(&stranger, &new_signer));

    // The new owner can't be the current owner or an API key.
    let api = Key::api(22);
    t.add_api_key(&api);
    assert!(!t.start_recovery(&guardian, &owner().signer(&t)));
    assert!(!t.start_recovery(&guardian, &api.signer(&t)));

    // An API key can't set a guardian.
    let (admin, _, _) = t.rules();
    let inv = t.self_invocation(
        "set_guardian",
        std::vec![scval(&t.e, Some(stranger.clone()))],
    );
    t.authorize(inv, &[admin], &[&api]);
    assert!(t.client().try_set_guardian(&Some(stranger)).is_err());
    assert_eq!(t.client().guardian(), Some(guardian.clone()));

    // Removing the guardian ends a pending recovery.
    assert!(t.start_recovery(&guardian, &new_signer));
    t.set_guardian(None);
    assert_eq!(t.client().recovery(), None);
}

// ------------------------------------------------------- encoding vectors
//
// The browser and the scripts build these same values in TypeScript
// (packages/stellar/src/treasury-account.ts). Its tests check the same hex.

#[test]
fn encoding_vectors_match_the_typescript_client() {
    let e = Env::default();
    let account = Address::from_str(
        &e,
        "CAAACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB6N4O",
    );
    let verifier = Address::from_str(
        &e,
        "CCV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XK5LVOV2XMCW",
    );
    let digest = AuthDigestPreimage {
        account: account.clone(),
        signature_payload: BytesN::from_array(&e, &[1u8; 32]),
        context_rule_ids: vec![&e, 1u32, 2, 2],
    }
    .digest(&e);
    assert_eq!(
        hex(&Bytes::from_array(&e, &digest.to_array())),
        "041b3502a572bd0c5346f26e4cf2e64120f105751c04b4e25f42f8169538c4a0"
    );
    let signer = Signer::External(verifier, Bytes::from_array(&e, &[5u8, 6, 7]));
    assert_eq!(hex(&signer.clone().to_xdr(&e)), "0000001000000001000000030000000f0000000845787465726e616c0000001200000001abababababababababababababababababababababababababababababababab0000000d0000000305060700");
    let sig = WebAuthnSigData {
        signature: BytesN::from_array(&e, &[3u8; 64]),
        authenticator_data: Bytes::from_array(&e, &[4u8; 37]),
        client_data: Bytes::from_slice(&e, b"{}"),
    };
    assert_eq!(hex(&sig.to_xdr(&e)), "0000001100000001000000030000000f0000001261757468656e74696361746f725f6461746100000000000d00000025040404040404040404040404040404040404040404040404040404040404040404040404040000000000000f0000000b636c69656e745f64617461000000000d000000027b7d00000000000f000000097369676e61747572650000000000000d0000004003030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303030303");
    let params = SpendingLimitAccountParams {
        spending_limit: 1_000_000_000,
        period_ledgers: 17_280,
    };
    assert_eq!(hex(&params.to_xdr(&e)), "0000001100000001000000020000000f0000000e706572696f645f6c656467657273000000000003000043800000000f0000000e7370656e64696e675f6c696d697400000000000a0000000000000000000000003b9aca00");
    let payload = AuthPayload {
        signers: map![&e, (signer, Bytes::from_array(&e, &[9u8; 4]))],
        context_rule_ids: vec![&e, 1u32, 2],
    };
    assert_eq!(hex(&payload.to_xdr(&e)), "0000001100000001000000020000000f00000010636f6e746578745f72756c655f696473000000100000000100000002000000030000000100000003000000020000000f000000077369676e657273000000001100000001000000010000001000000001000000030000000f0000000845787465726e616c0000001200000001abababababababababababababababababababababababababababababababab0000000d00000003050607000000000d0000000409090909");
}

fn hex(b: &Bytes) -> std::string::String {
    b.iter().map(|x| std::format!("{x:02x}")).collect()
}
