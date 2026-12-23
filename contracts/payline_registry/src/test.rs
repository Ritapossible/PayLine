extern crate std;

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Env, IntoVal,
};

const USDC: i128 = 10_000_000;
/// 1600.0000000 NGN per USD.
const CBN: i128 = 16_000_000_000;

struct Setup<'a> {
    env: Env,
    client: PaylineRegistryClient<'a>,
    token: TokenClient<'a>,
    admin: Address,
    treasury: Address,
    anchor: Address,
    fee_to: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let admin = Address::generate(&env);
    let treasury = Address::generate(&env);
    let anchor = Address::generate(&env);
    let settler = Address::generate(&env);
    let fee_to = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(10_000 * USDC));
    let id = env.register(
        PaylineRegistry,
        (
            admin.clone(),
            sac.address(),
            anchor.clone(),
            settler,
            fee_to.clone(),
            50u32,
            crate::test_oracle::feeds(&env, CBN).guard,
        ),
    );
    let client = PaylineRegistryClient::new(&env, &id);
    let token = TokenClient::new(&env, &sac.address());
    Setup {
        env,
        client,
        token,
        admin,
        treasury,
        anchor,
        fee_to,
    }
}

fn bank(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

fn destination(env: &Env, naira_bps: u32, wallet: &Address, bank_no: u8) -> Destination {
    Destination {
        naira_bps,
        usdc_wallet: wallet.clone(),
        bank_ref: bank(env, bank_no),
    }
}

/// Invites and accepts a human payee; returns (id, owner, wallet).
fn add_human(s: &Setup, naira_bps: u32, bank_no: u8) -> (u32, Address, Address) {
    let owner = Address::generate(&s.env);
    let wallet = Address::generate(&s.env);
    let id = s
        .client
        .invite_payee(&s.treasury, &owner, &PayeeKind::Human, &None);
    s.client
        .accept_invite(&id, &destination(&s.env, naira_bps, &wallet, bank_no));
    (id, owner, wallet)
}

/// The payee's current USDC wallet, as a preview would show it, or a fresh
/// address for a payee with no destination.
fn wallet_of(s: &Setup, payee_id: u32) -> Address {
    match s.client.try_destination(&payee_id) {
        Ok(Ok(d)) => d.usdc_wallet,
        _ => Address::generate(&s.env),
    }
}

fn leg(s: &Setup, payee_id: u32, gross: i128, bps: u32, bank_no: u8, ngn_out: i128) -> PayrollLeg {
    PayrollLeg {
        payee_id,
        gross_usdc: gross,
        expected_naira_bps: bps,
        expected_bank_ref: bank(&s.env, bank_no),
        expected_usdc_wallet: wallet_of(s, payee_id),
        ngn_out,
        quote_id: String::from_str(&s.env, if ngn_out > 0 { "qt_1" } else { "" }),
    }
}

#[test]
fn payroll_pays_every_leg_and_writes_receipts() {
    let s = setup();
    let (ada, _, ada_wallet) = add_human(&s, 7000, 1);
    let (tunde, _, tunde_wallet) = add_human(&s, 10_000, 2);
    let (chika, _, chika_wallet) = add_human(&s, 0, 3);

    // Ada: 1000 USDC gross, 700 to naira at 1580.25 => 1,106,175 NGN.
    let legs = vec![
        &s.env,
        leg(&s, ada, 1000 * USDC, 7000, 1, 110_617_500),
        leg(&s, tunde, 500 * USDC, 10_000, 2, 79_012_500),
        leg(&s, chika, 200 * USDC, 0, 3, 0),
    ];
    let spent = s
        .client
        .run_payroll(&s.treasury, &42, &0, &legs, &CBN, &20_261_215);

    // Fees: 0.5% of each gross = 5 + 2.5 + 1 USDC.
    let fee = 85 * USDC / 10;
    assert_eq!(spent, 1700 * USDC + fee);
    assert_eq!(s.token.balance(&ada_wallet), 300 * USDC);
    assert_eq!(s.token.balance(&tunde_wallet), 0);
    assert_eq!(s.token.balance(&chika_wallet), 200 * USDC);
    assert_eq!(s.token.balance(&s.anchor), 1200 * USDC);
    assert_eq!(s.token.balance(&s.fee_to), fee);
    assert_eq!(s.token.balance(&s.treasury), 10_000 * USDC - spent);

    let receipt = s.client.receipt(&ReceiptSource::Payroll(42, ada));
    assert_eq!(receipt.usdc_leg, 300 * USDC);
    assert_eq!(receipt.naira_leg_usdc, 700 * USDC);
    assert_eq!(receipt.executed_rate, 15_802_500_000);
    assert_eq!(receipt.gap_bps, 123);
    assert_eq!(receipt.fee_usdc, 5 * USDC);
    assert_eq!(receipt.status, ReceiptStatus::Settled);
    assert_eq!(receipt.bank_ref, Some(bank(&s.env, 1)));

    // An all-USDC payee is final at once and has no bank reference.
    let chika_receipt = s.client.receipt(&ReceiptSource::Payroll(42, chika));
    assert_eq!(chika_receipt.status, ReceiptStatus::Paid);
    assert_eq!(chika_receipt.bank_ref, None);
    assert_eq!(s.client.run(&s.treasury, &42, &0), Some(3));
}

#[test]
fn receipts_are_kept_alive_for_days_not_months() {
    // Rent is paid per ledger kept alive. Renewing to the network maximum made
    // one payroll cost more than a transaction may carry on 22 Dec 2026.
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    s.client
        .run_payroll(&s.treasury, &7, &0, &legs, &CBN, &20_261_215);
    s.client.receipt(&ReceiptSource::Payroll(7, ada));
    s.env.as_contract(&s.client.address, || {
        use soroban_sdk::testutils::storage::Persistent as _;
        let keys = [
            DataKey::PayrollReceipt(7, ada),
            DataKey::Run(s.treasury.clone(), 7, 0),
            DataKey::Owed,
            DataKey::Payee(ada),
        ];
        for (i, key) in keys.iter().enumerate() {
            let ttl = s.env.storage().persistent().get_ttl(key);
            assert!(ttl > 0 && ttl <= ENTRY_TTL, "entry {i} lives {ttl} ledgers");
        }
    });
}

#[test]
fn only_the_owner_can_change_a_destination() {
    let s = setup();
    let (ada, owner, wallet) = add_human(&s, 7000, 1);
    let redirect = destination(&s.env, 10_000, &Address::generate(&s.env), 9);

    for intruder in [
        s.admin.clone(),
        s.treasury.clone(),
        Address::generate(&s.env),
    ] {
        let result = s
            .client
            .mock_auths(&[MockAuth {
                address: &intruder,
                invoke: &MockAuthInvoke {
                    contract: &s.client.address,
                    fn_name: "set_destination",
                    args: (ada, redirect.clone()).into_val(&s.env),
                    sub_invokes: &[],
                },
            }])
            .try_set_destination(&ada, &redirect);
        assert!(result.is_err(), "a non-owner changed the destination");
    }
    assert_eq!(
        s.client.destination(&ada),
        destination(&s.env, 7000, &wallet, 1)
    );

    let owners_choice = destination(&s.env, 5000, &wallet, 4);
    s.client
        .mock_auths(&[MockAuth {
            address: &owner,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "set_destination",
                args: (ada, owners_choice.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .set_destination(&ada, &owners_choice);
    assert_eq!(s.client.destination(&ada), owners_choice);
}

#[test]
fn an_agent_cannot_redirect_its_own_pay() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let agent = Address::generate(&s.env);
    let wallet = Address::generate(&s.env);
    let id = s
        .client
        .invite_payee(&s.treasury, &owner, &PayeeKind::Agent, &Some(agent.clone()));
    s.client
        .accept_invite(&id, &destination(&s.env, 5000, &wallet, 1));

    let grab = destination(&s.env, 0, &agent, 7);
    let result = s
        .client
        .mock_auths(&[MockAuth {
            address: &agent,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "set_destination",
                args: (id, grab.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_set_destination(&id, &grab);
    assert!(result.is_err());
    assert_eq!(s.client.payee(&id).owner, owner);
}

#[test]
fn invites_must_match_their_kind() {
    let s = setup();
    let owner = Address::generate(&s.env);
    assert_eq!(
        s.client
            .try_invite_payee(&s.treasury, &owner, &PayeeKind::Agent, &None),
        Err(Ok(Error::InvalidPayee))
    );
    assert_eq!(
        s.client
            .try_invite_payee(&s.treasury, &owner, &PayeeKind::Agent, &Some(owner.clone())),
        Err(Ok(Error::InvalidPayee))
    );
    assert_eq!(
        s.client.try_invite_payee(
            &s.treasury,
            &owner,
            &PayeeKind::Human,
            &Some(Address::generate(&s.env))
        ),
        Err(Ok(Error::InvalidPayee))
    );
}

#[test]
fn invites_are_accepted_once_with_a_valid_split() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let wallet = Address::generate(&s.env);
    let id = s
        .client
        .invite_payee(&s.treasury, &owner, &PayeeKind::Human, &None);
    assert!(!s.client.payee(&id).active);
    assert_eq!(
        s.client
            .try_accept_invite(&id, &destination(&s.env, 10_001, &wallet, 1)),
        Err(Ok(Error::InvalidBps))
    );
    s.client
        .accept_invite(&id, &destination(&s.env, 6000, &wallet, 1));
    assert_eq!(
        s.client
            .try_accept_invite(&id, &destination(&s.env, 6000, &wallet, 1)),
        Err(Ok(Error::AlreadyAccepted))
    );
}

#[test]
fn a_destination_changed_after_preview_stops_the_run() {
    let s = setup();
    let (ada, _, wallet) = add_human(&s, 7000, 1);
    s.client
        .set_destination(&ada, &destination(&s.env, 7000, &wallet, 2));
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::DestinationChanged))
    );
    assert_eq!(s.token.balance(&s.treasury), 10_000 * USDC);
}

#[test]
fn a_destination_changed_mid_run_stops_every_leg() {
    // Preview: Ada, Tunde and Chika. Before the run lands, Tunde (the second leg) changes
    // their bank. The whole call is refused: Ada, checked first, is not paid either.
    let s = setup();
    let (ada, _, ada_wallet) = add_human(&s, 0, 1);
    let (tunde, _, tunde_wallet) = add_human(&s, 7000, 2);
    let (chika, _, chika_wallet) = add_human(&s, 0, 3);
    let legs = vec![
        &s.env,
        leg(&s, ada, 100 * USDC, 0, 1, 0),
        leg(&s, tunde, 100 * USDC, 7000, 2, 11_061_750),
        leg(&s, chika, 100 * USDC, 0, 3, 0),
    ];
    s.client
        .set_destination(&tunde, &destination(&s.env, 7000, &tunde_wallet, 9));
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &5, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::DestinationChanged))
    );
    assert_eq!(s.token.balance(&ada_wallet), 0);
    assert_eq!(s.token.balance(&chika_wallet), 0);
    assert_eq!(s.token.balance(&s.treasury), 10_000 * USDC);
    assert_eq!(
        s.client.try_receipt(&ReceiptSource::Payroll(5, ada)),
        Err(Ok(Error::ReceiptNotFound))
    );
    assert_eq!(s.client.run(&s.treasury, &5, &0), None);

    // A fresh preview with Tunde's new bank goes through.
    let legs = vec![
        &s.env,
        leg(&s, ada, 100 * USDC, 0, 1, 0),
        leg(&s, tunde, 100 * USDC, 7000, 9, 11_061_750),
        leg(&s, chika, 100 * USDC, 0, 3, 0),
    ];
    s.client
        .run_payroll(&s.treasury, &5, &0, &legs, &CBN, &20_261_215);
    assert_eq!(s.token.balance(&ada_wallet), 100 * USDC);
}

#[test]
fn a_short_treasury_is_refused_before_anything_moves() {
    // The treasury holds 10,000 USDC; this run needs 9,000 + 3,000 + the 0.5% fee.
    let s = setup();
    let (ada, _, ada_wallet) = add_human(&s, 0, 1);
    let (tunde, _, _) = add_human(&s, 10_000, 2);
    let legs = vec![
        &s.env,
        leg(&s, ada, 9_000 * USDC, 0, 1, 0),
        leg(&s, tunde, 3_000 * USDC, 10_000, 2, 480_000_000),
    ];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &6, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::InsufficientBalance))
    );
    assert_eq!(s.token.balance(&ada_wallet), 0);
    assert_eq!(s.token.balance(&s.anchor), 0);
    assert_eq!(s.token.balance(&s.treasury), 10_000 * USDC);
    assert_eq!(s.client.run(&s.treasury, &6, &0), None);

    // Exactly enough is fine: 9,950 gross + 49.75 fee = 9,999.75.
    let legs = vec![&s.env, leg(&s, ada, 9_950 * USDC, 0, 1, 0)];
    s.client
        .run_payroll(&s.treasury, &6, &0, &legs, &CBN, &20_261_215);
    assert_eq!(s.token.balance(&ada_wallet), 9_950 * USDC);
}

#[test]
fn absurd_rates_and_amounts_are_refused() {
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    let ok = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &7, &0, &ok, &(math::MAX_RATE + 1), &20_261_215),
        Err(Ok(Error::InvalidRate))
    );
    let huge_gross = vec![
        &s.env,
        leg(&s, ada, math::MAX_USDC + 1, 7000, 1, 11_061_750),
    ];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &7, &0, &huge_gross, &CBN, &20_261_215),
        Err(Ok(Error::InvalidAmount))
    );
    let huge_naira = vec![
        &s.env,
        leg(&s, ada, 100 * USDC, 7000, 1, math::MAX_KOBO + 1),
    ];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &7, &0, &huge_naira, &CBN, &20_261_215),
        Err(Ok(Error::InvalidAmount))
    );
    s.client
        .run_payroll(&s.treasury, &7, &0, &ok, &CBN, &20_261_215);
}

#[test]
fn runs_and_payees_cannot_be_paid_twice() {
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    s.client
        .run_payroll(&s.treasury, &7, &0, &legs, &CBN, &20_261_215);
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &7, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::RunExists))
    );
    // Same payee in a second chunk of the same run.
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &7, &1, &legs, &CBN, &20_261_215),
        Err(Ok(Error::DuplicatePayee))
    );
    // Same payee twice in one chunk.
    let twice = vec![
        &s.env,
        leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750),
        leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750),
    ];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &8, &0, &twice, &CBN, &20_261_215),
        Err(Ok(Error::DuplicatePayee))
    );
}

#[test]
fn run_input_is_validated() {
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    let empty: Vec<PayrollLeg> = vec![&s.env];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &empty, &CBN, &20_261_215),
        Err(Ok(Error::EmptyRun))
    );

    let mut many = Vec::new(&s.env);
    for _ in 0..=MAX_LEGS {
        many.push_back(leg(&s, ada, USDC, 7000, 1, 1_106_175));
    }
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &many, &CBN, &20_261_215),
        Err(Ok(Error::TooManyLegs))
    );

    let no_quote = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 0)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &no_quote, &CBN, &20_261_215),
        Err(Ok(Error::MissingQuote))
    );
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &legs, &0, &20_261_215),
        Err(Ok(Error::InvalidRate))
    );
    let zero = vec![&s.env, leg(&s, ada, 0, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &zero, &CBN, &20_261_215),
        Err(Ok(Error::InvalidAmount))
    );
}

#[test]
fn removed_or_unaccepted_payees_are_not_paid() {
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    s.client.remove_payee(&ada);
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::PayeeInactive))
    );

    let pending = s.client.invite_payee(
        &s.treasury,
        &Address::generate(&s.env),
        &PayeeKind::Human,
        &None,
    );
    let legs = vec![&s.env, leg(&s, pending, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &2, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::PayeeInactive))
    );
}

#[test]
fn payroll_needs_the_treasury_signature() {
    let s = setup();
    let (ada, _, _) = add_human(&s, 7000, 1);
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    let result = s
        .client
        .mock_auths(&[MockAuth {
            address: &s.admin,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "run_payroll",
                args: (1u64, 0u32, legs.clone(), CBN, 20_261_215u32).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215);
    assert!(result.is_err());
}

/// A distinct, non-zero deposit transaction hash per payout.
pub(crate) fn deposit_tx(env: &Env, payout_id: u64) -> BytesN<32> {
    let mut tx = [0xab; 32];
    tx[..8].copy_from_slice(&payout_id.to_be_bytes());
    BytesN::from_array(env, &tx)
}

fn payout(s: &Setup, id: u64) -> PayoutRecord {
    PayoutRecord {
        payout_id: id,
        bank_ref: bank(&s.env, 5),
        usdc_paid: 316_402_100, // 31.64021 USDC
        ngn_out: 5_000_000,     // 50,000.00 NGN
        reference_rate: CBN,
        reference_date: 20_261_215,
        fee_usdc: 1_582_011,
        quote_id: String::from_str(&s.env, "qt_9"),
        deposit_tx: deposit_tx(&s.env, id),
    }
}

#[test]
fn single_payout_receipts_are_append_only() {
    let s = setup();
    s.client.record_payout(&payout(&s, 99));
    assert_eq!(
        s.client.try_record_payout(&payout(&s, 99)),
        Err(Ok(Error::PayoutExists))
    );

    let source = ReceiptSource::Payout(99);
    let receipt = s.client.receipt(&source);
    assert_eq!(receipt.executed_rate, 15_802_676_404); // same as packages/shared executedRate()
    assert_eq!(receipt.gap_bps, 123);
    assert_eq!(receipt.status, ReceiptStatus::Settled);

    let reference = String::from_str(&s.env, "TRF_123");
    s.client.mark_bank_paid(&source, &reference);
    let paid = s.client.receipt(&source);
    assert_eq!(paid.status, ReceiptStatus::Paid);
    assert_eq!(paid.bank_reference, Some(reference.clone()));
    assert_eq!(paid.ngn_out, receipt.ngn_out);

    assert_eq!(
        s.client.try_mark_bank_paid(&source, &reference),
        Err(Ok(Error::ReceiptFinal))
    );
    assert_eq!(
        s.client
            .try_mark_refunded(&source, &BytesN::from_array(&s.env, &[1; 32])),
        Err(Ok(Error::ReceiptFinal))
    );
}

#[test]
fn failed_bank_transfers_are_marked_refunded() {
    let s = setup();
    s.client.record_payout(&payout(&s, 5));
    let source = ReceiptSource::Payout(5);
    let refund = BytesN::from_array(&s.env, &[3; 32]);
    s.client.mark_refunded(&source, &refund);
    let receipt = s.client.receipt(&source);
    assert_eq!(receipt.status, ReceiptStatus::Refunded);
    assert_eq!(receipt.refund_tx, Some(refund));
    assert_eq!(
        s.client
            .try_mark_bank_paid(&source, &String::from_str(&s.env, "x")),
        Err(Ok(Error::ReceiptFinal))
    );
    assert_eq!(
        s.client.try_receipt(&ReceiptSource::Payout(6)),
        Err(Ok(Error::ReceiptNotFound))
    );
}

#[test]
fn only_the_settler_records_payouts() {
    let s = setup();
    let record = payout(&s, 1);
    let result = s
        .client
        .mock_auths(&[MockAuth {
            address: &s.admin,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "record_payout",
                args: (record.clone(),).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_record_payout(&record);
    assert!(result.is_err());
}

#[test]
fn a_usdc_wallet_changed_after_preview_stops_the_run() {
    // The bank and split are unchanged; only the USDC wallet moved.
    let s = setup();
    let (ada, _, wallet) = add_human(&s, 5000, 1);
    let previewed = leg(&s, ada, 100 * USDC, 5000, 1, 7_901_250);
    let moved = Address::generate(&s.env);
    s.client
        .set_destination(&ada, &destination(&s.env, 5000, &moved, 1));
    let legs = vec![&s.env, previewed];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::DestinationChanged))
    );
    assert_eq!(s.token.balance(&wallet), 0);
    assert_eq!(s.token.balance(&moved), 0);

    // An all-naira leg checks the wallet too: any change to the destination stops it.
    let (tunde, _, _) = add_human(&s, 10_000, 2);
    let mut stale = leg(&s, tunde, 100 * USDC, 10_000, 2, 15_802_500);
    stale.expected_usdc_wallet = Address::generate(&s.env);
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &2, &0, &vec![&s.env, stale], &CBN, &20_261_215),
        Err(Ok(Error::DestinationChanged))
    );

    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 5000, 1, 7_901_250)];
    s.client
        .run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215);
    assert_eq!(s.token.balance(&moved), 50 * USDC);
}

#[test]
fn a_removed_payee_comes_back_only_when_its_owner_accepts_again() {
    let s = setup();
    let (ada, owner, wallet) = add_human(&s, 7000, 1);
    s.client.remove_payee(&ada);
    assert_eq!(
        s.client
            .try_accept_invite(&ada, &destination(&s.env, 0, &wallet, 1)),
        Err(Ok(Error::AlreadyAccepted))
    );

    // Only the admin re-invites, and only a removed payee.
    let (bola, _, _) = add_human(&s, 0, 2);
    assert_eq!(
        s.client.try_reinvite_payee(&bola),
        Err(Ok(Error::PayeeNotRemoved))
    );
    let intruder = Address::generate(&s.env);
    let refused = s
        .client
        .mock_auths(&[MockAuth {
            address: &intruder,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "reinvite_payee",
                args: (ada,).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_reinvite_payee(&ada);
    assert!(refused.is_err());

    s.client.reinvite_payee(&ada);
    let payee = s.client.payee(&ada);
    assert!(!payee.accepted && !payee.active);
    // Still not payable, and nobody but the owner can set where pay goes.
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 7000, 1, 11_061_750)];
    assert_eq!(
        s.client
            .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215),
        Err(Ok(Error::PayeeInactive))
    );
    let grab = destination(&s.env, 0, &s.admin, 9);
    let refused = s
        .client
        .mock_auths(&[MockAuth {
            address: &s.admin,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "accept_invite",
                args: (ada, grab.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_accept_invite(&ada, &grab);
    assert!(refused.is_err());

    let chosen = destination(&s.env, 2000, &wallet, 4);
    s.client
        .mock_auths(&[MockAuth {
            address: &owner,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "accept_invite",
                args: (ada, chosen.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .accept_invite(&ada, &chosen);
    assert!(s.client.payee(&ada).active);
    assert_eq!(s.client.destination(&ada), chosen);
}

#[test]
fn a_withdrawn_invite_can_no_longer_be_accepted() {
    let s = setup();
    let owner = Address::generate(&s.env);
    let id = s
        .client
        .invite_payee(&s.treasury, &owner, &PayeeKind::Human, &None);
    s.client.remove_payee(&id);
    let wallet = Address::generate(&s.env);
    assert_eq!(
        s.client
            .try_accept_invite(&id, &destination(&s.env, 0, &wallet, 1)),
        Err(Ok(Error::AlreadyAccepted))
    );
    assert!(!s.client.payee(&id).active);
    assert_eq!(
        s.client.try_destination(&id),
        Err(Ok(Error::PayeeNotAccepted))
    );
    s.client.reinvite_payee(&id);
    s.client
        .accept_invite(&id, &destination(&s.env, 0, &wallet, 1));
    assert!(s.client.payee(&id).active);
}

#[test]
fn reference_dates_must_be_plausible() {
    let s = setup();
    let (chika, _, _) = add_human(&s, 0, 3);
    let legs = vec![&s.env, leg(&s, chika, 100 * USDC, 0, 3, 0)];
    for bad in [
        0u32, 19_991_231, 21_010_101, 20_261_301, 20_260_010, 20_261_200, 20_261_232,
    ] {
        assert_eq!(
            s.client
                .try_run_payroll(&s.treasury, &1, &0, &legs, &CBN, &bad),
            Err(Ok(Error::InvalidDate)),
            "{bad}"
        );
        let mut record = payout(&s, 1);
        record.reference_date = bad;
        assert_eq!(
            s.client.try_record_payout(&record),
            Err(Ok(Error::InvalidDate))
        );
    }
    s.client
        .run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_231);
}

#[test]
fn a_payout_keeps_its_deposit_and_needs_one() {
    let s = setup();
    let record = payout(&s, 7);
    s.client.record_payout(&record);
    assert_eq!(s.client.payout_deposit(&7), Some(record.deposit_tx.clone()));
    assert_eq!(s.client.payout_deposit(&8), None);

    let mut missing = payout(&s, 8);
    missing.deposit_tx = BytesN::from_array(&s.env, &[0; 32]);
    assert_eq!(
        s.client.try_record_payout(&missing),
        Err(Ok(Error::MissingDeposit))
    );
    assert_eq!(s.client.reserves().open_receipts, 1);

    // One transaction can pay several deposit addresses, so it may back more than one payout.
    let mut batch = payout(&s, 9);
    batch.deposit_tx = record.deposit_tx.clone();
    s.client.record_payout(&batch);
    assert_eq!(s.client.payout_deposit(&9), Some(record.deposit_tx.clone()));
}

// ------------------------------------------------- requiring bank proofs

#[contracttype]
enum ProofKey {
    Registry,
    Final(ReceiptSource),
}

/// Stands in for `payline_bank_proof` (its own tests run the real pair).
#[contract]
struct MockProofs;

#[contractimpl]
impl MockProofs {
    pub fn __constructor(env: Env, registry: Address) {
        env.storage().instance().set(&ProofKey::Registry, &registry);
    }
    pub fn config(env: Env) -> crate::bank_proof::BankProofConfig {
        crate::bank_proof::BankProofConfig {
            registry: env.storage().instance().get(&ProofKey::Registry).unwrap(),
            attestors: Vec::new(&env),
            endpoint: String::from_str(&env, "https://bank.test"),
        }
    }
    pub fn set_final(env: Env, source: ReceiptSource, transfer_id: String) {
        env.storage()
            .instance()
            .set(&ProofKey::Final(source), &transfer_id);
    }
    pub fn final_transfer_id(env: Env, source: ReceiptSource) -> Option<String> {
        env.storage().instance().get(&ProofKey::Final(source))
    }
}

#[test]
fn bank_proofs_are_off_by_default_and_set_once_by_the_admin() {
    let s = setup();
    assert_eq!(s.client.bank_proof(), None);
    let proofs = s.env.register(MockProofs, (s.client.address.clone(),));
    let elsewhere = s.env.register(MockProofs, (Address::generate(&s.env),));
    assert_eq!(
        s.client.try_set_bank_proof(&elsewhere),
        Err(Ok(Error::BankProofWrongRegistry))
    );

    let refused = s
        .client
        .mock_auths(&[MockAuth {
            address: &s.treasury,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "set_bank_proof",
                args: (proofs.clone(),).into_val(&s.env),
                sub_invokes: &[],
            },
        }])
        .try_set_bank_proof(&proofs);
    assert!(refused.is_err(), "only the admin sets it");

    s.client.set_bank_proof(&proofs);
    assert_eq!(s.client.bank_proof(), Some(proofs.clone()));
    let other = s.env.register(MockProofs, (s.client.address.clone(),));
    assert_eq!(
        s.client.try_set_bank_proof(&other),
        Err(Ok(Error::BankProofAlreadySet))
    );
}

#[test]
fn with_bank_proofs_required_a_receipt_is_paid_only_with_a_final_proof() {
    let s = setup();
    let proofs = s.env.register(MockProofs, (s.client.address.clone(),));
    s.client.set_bank_proof(&proofs);
    let mock = MockProofsClient::new(&s.env, &proofs);

    s.client.record_payout(&payout(&s, 3));
    let source = ReceiptSource::Payout(3);
    let transfer = String::from_str(&s.env, "API-TRANSFER-1");
    assert_eq!(
        s.client.try_mark_bank_paid(&source, &transfer),
        Err(Ok(Error::BankProofMissing))
    );
    // A final proof of another transfer doesn't count either.
    mock.set_final(&source, &String::from_str(&s.env, "API-TRANSFER-2"));
    assert_eq!(
        s.client.try_mark_bank_paid(&source, &transfer),
        Err(Ok(Error::BankProofMissing))
    );
    assert_eq!(s.client.reserves().open_receipts, 1);

    mock.set_final(&source, &transfer);
    s.client.mark_bank_paid(&source, &transfer);
    assert_eq!(s.client.receipt(&source).status, ReceiptStatus::Paid);
    assert_eq!(s.client.reserves().open_receipts, 0);

    // A refund needs no bank proof: the attestor never signs a refusal.
    s.client.record_payout(&payout(&s, 4));
    s.client.mark_refunded(
        &ReceiptSource::Payout(4),
        &BytesN::from_array(&s.env, &[2; 32]),
    );
    assert_eq!(s.client.reserves().open_receipts, 0);
}

// ------------------------------------------------------------ many employers

/// A second business with its own USDC, inviting and paying its own payee (USDC only).
fn second_employer(s: &Setup) -> (Address, u32) {
    let boss = Address::generate(&s.env);
    StellarAssetClient::new(&s.env, &s.token.address).mint(&boss, &(1_000 * USDC));
    let owner = Address::generate(&s.env);
    let wallet = Address::generate(&s.env);
    let id = s
        .client
        .invite_payee(&boss, &owner, &PayeeKind::Human, &None);
    s.client
        .accept_invite(&id, &destination(&s.env, 0, &wallet, 0));
    (boss, id)
}

#[test]
fn every_employer_pays_only_its_own_payees_from_its_own_account() {
    let s = setup();
    let (ada, _, ada_wallet) = add_human(&s, 0, 1);
    let (boss, bola) = second_employer(&s);
    assert_eq!(s.client.payee(&ada).employer, s.treasury);
    assert_eq!(s.client.payee(&bola).employer, boss);

    // The second business can't pay the first one's payee, even with its own money...
    assert_eq!(
        s.client.try_run_payroll(
            &boss,
            &1,
            &0,
            &vec![&s.env, leg(&s, ada, 10 * USDC, 0, 1, 0)],
            &CBN,
            &20_261_215
        ),
        Err(Ok(Error::NotEmployer))
    );
    // ...or mix one into its own run.
    let mixed = vec![
        &s.env,
        leg(&s, bola, 10 * USDC, 0, 0, 0),
        leg(&s, ada, 10 * USDC, 0, 1, 0),
    ];
    assert_eq!(
        s.client
            .try_run_payroll(&boss, &1, &0, &mixed, &CBN, &20_261_215),
        Err(Ok(Error::NotEmployer))
    );

    // Each pays its own, from its own account; run ids are per employer, so both can use run 1.
    let before = s.token.balance(&s.treasury);
    s.client.run_payroll(
        &boss,
        &1,
        &0,
        &vec![&s.env, leg(&s, bola, 10 * USDC, 0, 0, 0)],
        &CBN,
        &20_261_215,
    );
    assert_eq!(
        s.token.balance(&s.treasury),
        before,
        "the first employer paid nothing for the second"
    );
    assert_eq!(
        s.token.balance(&boss),
        1_000 * USDC - 10 * USDC - 10 * USDC / 200
    );
    s.client.run_payroll(
        &s.treasury,
        &1,
        &0,
        &vec![&s.env, leg(&s, ada, 10 * USDC, 0, 1, 0)],
        &CBN,
        &20_261_215,
    );
    assert_eq!(s.token.balance(&ada_wallet), 10 * USDC);
    assert_eq!(s.client.run(&boss, &1, &0), Some(1));
    assert_eq!(s.client.run(&s.treasury, &1, &0), Some(1));
    assert_eq!(s.client.run(&Address::generate(&s.env), &1, &0), None);
}

/// Calls `fn_name` on the registry with only `who`'s signature mocked; true if the call succeeded.
fn signed_by(
    s: &Setup,
    who: &Address,
    fn_name: &'static str,
    args: soroban_sdk::Vec<soroban_sdk::Val>,
) -> bool {
    let auths = [MockAuth {
        address: who,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name,
            args: args.clone(),
            sub_invokes: &[],
        },
    }];
    s.env.mock_auths(&auths);
    let ok = s
        .env
        .try_invoke_contract::<soroban_sdk::Val, soroban_sdk::Error>(
            &s.client.address,
            &soroban_sdk::Symbol::new(&s.env, fn_name),
            args,
        )
        .is_ok();
    s.env.mock_all_auths();
    ok
}

#[test]
fn only_the_payees_employer_signs_its_invite_removal_and_reinvite() {
    let s = setup();
    let (boss, bola) = second_employer(&s);
    // The operator and the other business can't remove the second business's payee.
    assert!(!signed_by(
        &s,
        &s.admin,
        "remove_payee",
        (bola,).into_val(&s.env)
    ));
    assert!(!signed_by(
        &s,
        &s.treasury,
        "remove_payee",
        (bola,).into_val(&s.env)
    ));
    assert!(s.client.payee(&bola).active);
    assert!(signed_by(
        &s,
        &boss,
        "remove_payee",
        (bola,).into_val(&s.env)
    ));
    assert!(!s.client.payee(&bola).active);
    assert!(!signed_by(
        &s,
        &s.admin,
        "reinvite_payee",
        (bola,).into_val(&s.env)
    ));
    assert!(signed_by(
        &s,
        &boss,
        "reinvite_payee",
        (bola,).into_val(&s.env)
    ));

    // Inviting in a business's name needs that business's signature, not the operator's.
    let owner = Address::generate(&s.env);
    let args = (
        boss.clone(),
        owner.clone(),
        PayeeKind::Human,
        Option::<Address>::None,
    )
        .into_val(&s.env);
    assert!(!signed_by(&s, &s.admin, "invite_payee", args));
    let args = (
        boss.clone(),
        owner,
        PayeeKind::Human,
        Option::<Address>::None,
    )
        .into_val(&s.env);
    assert!(signed_by(&s, &boss, "invite_payee", args));
}
