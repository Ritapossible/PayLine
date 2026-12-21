//! The rate guard and proof of reserves, against real SEP-40 feed contracts.
extern crate std;

use super::*;
use payline_rate_feed::{Asset as FeedAsset, RateFeed, RateFeedClient};
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Env, Symbol,
};

const USDC: i128 = 10_000_000;
/// 1600.0000000 NGN per USD.
const CBN: i128 = 16_000_000_000;
/// Ledger time in every test.
pub(crate) const NOW: u64 = 1_800_000_000;
/// SEP-40 prices here use 14 decimals, as Reflector does.
const ONE: i128 = 100_000_000_000_000;

pub(crate) struct Feeds<'a> {
    pub ngn: RateFeedClient<'a>,
    pub usdc: RateFeedClient<'a>,
    pub guard: RateGuard,
}

fn ngn_asset(env: &Env) -> FeedAsset {
    FeedAsset::Other(Symbol::new(env, "NGN"))
}

fn usdc_asset(env: &Env) -> FeedAsset {
    FeedAsset::Other(Symbol::new(env, "USDC"))
}

/// US dollars per naira (14 decimals) for a rate in naira per US dollar (7 decimals).
fn usd_per_naira(naira_per_usd: i128) -> i128 {
    ONE * 10_000_000 / naira_per_usd
}

/// Two feeds (the naira and USDC in US dollars) with fresh prices, USDC at 1 USD,
/// and a guard allowing 5% either way. Needs auths mocked.
pub(crate) fn feeds<'a>(env: &Env, naira_per_usd: i128) -> Feeds<'a> {
    env.ledger().set_timestamp(NOW);
    let feed = |asset: FeedAsset| {
        let id = env.register(
            RateFeed,
            (
                Address::generate(env),
                FeedAsset::Other(symbol_short!("USD")),
                vec![env, asset],
                14u32,
                300u32,
            ),
        );
        RateFeedClient::new(env, &id)
    };
    let ngn = feed(ngn_asset(env));
    let usdc = feed(usdc_asset(env));
    ngn.set_price(&ngn_asset(env), &usd_per_naira(naira_per_usd), &NOW);
    usdc.set_price(&usdc_asset(env), &ONE, &NOW);
    let guard = RateGuard {
        ngn: OracleFeed {
            contract: ngn.address.clone(),
            asset: OracleAsset::Other(Symbol::new(env, "NGN")),
            max_age: 3_600,
        },
        usdc: OracleFeed {
            contract: usdc.address.clone(),
            asset: OracleAsset::Other(Symbol::new(env, "USDC")),
            max_age: 3_600,
        },
        max_reference_drift_bps: 500,
        max_executed_gap_bps: 500,
    };
    Feeds { ngn, usdc, guard }
}

struct Setup<'a> {
    env: Env,
    client: PaylineRegistryClient<'a>,
    token: TokenClient<'a>,
    feeds: Feeds<'a>,
    treasury: Address,
    anchor: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let treasury = Address::generate(&env);
    let anchor = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(10_000 * USDC));
    let feeds = feeds(&env, CBN);
    let id = env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            treasury.clone(),
            sac.address(),
            anchor.clone(),
            Address::generate(&env),
            Address::generate(&env),
            50u32,
            feeds.guard.clone(),
        ),
    );
    Setup {
        client: PaylineRegistryClient::new(&env, &id),
        token: TokenClient::new(&env, &sac.address()),
        env,
        feeds,
        treasury,
        anchor,
    }
}

fn add_human(s: &Setup, naira_bps: u32, bank_no: u8) -> u32 {
    let owner = Address::generate(&s.env);
    let id = s.client.invite_payee(&owner, &PayeeKind::Human, &None);
    s.client.accept_invite(
        &id,
        &Destination {
            naira_bps,
            usdc_wallet: Address::generate(&s.env),
            bank_ref: BytesN::from_array(&s.env, &[bank_no; 32]),
        },
    );
    id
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
        expected_bank_ref: BytesN::from_array(&s.env, &[bank_no; 32]),
        expected_usdc_wallet: wallet_of(s, payee_id),
        ngn_out,
        quote_id: String::from_str(&s.env, if ngn_out > 0 { "qt_1" } else { "" }),
    }
}

/// 100 USDC for naira at `rate` (naira per USD, 7 decimals).
fn payout(s: &Setup, id: u64, reference_rate: i128, rate: i128) -> PayoutRecord {
    PayoutRecord {
        payout_id: id,
        bank_ref: BytesN::from_array(&s.env, &[9; 32]),
        usdc_paid: 100 * USDC,
        ngn_out: 100 * rate / 100_000,
        reference_rate,
        reference_date: 20_261_215,
        fee_usdc: USDC / 2,
        quote_id: String::from_str(&s.env, "qt_9"),
        deposit_tx: crate::test::deposit_tx(&s.env, id),
    }
}

#[test]
fn reads_the_oracle_rate_from_both_feeds() {
    let s = setup();
    let rate = s.client.oracle_rate();
    assert_eq!(rate.rate, CBN);
    assert_eq!(rate.ngn_timestamp, NOW);
    assert_eq!(rate.usdc_timestamp, NOW);

    // USDC a little under a dollar means fewer naira per USDC.
    s.env.ledger().set_timestamp(NOW + 10);
    s.feeds
        .usdc
        .set_price(&usdc_asset(&s.env), &(ONE / 10_000 * 9_998), &(NOW + 10));
    assert_eq!(s.client.oracle_rate().rate, 15_996_800_000);
}

#[test]
fn receipts_carry_the_oracle_rate() {
    let s = setup();
    let ada = add_human(&s, 7000, 1);
    let chika = add_human(&s, 0, 2);
    // 700 USDC to naira at 1580.25 (123 bps under the CBN, inside 500).
    let legs = vec![
        &s.env,
        leg(&s, ada, 1000 * USDC, 7000, 1, 110_617_500),
        leg(&s, chika, 200 * USDC, 0, 2, 0),
    ];
    s.client.run_payroll(&1, &0, &legs, &CBN, &20_261_215);
    assert_eq!(
        s.client
            .receipt(&ReceiptSource::Payroll(1, ada))
            .oracle_rate,
        CBN
    );
    // A USDC-only leg has no naira rate to check.
    assert_eq!(
        s.client
            .receipt(&ReceiptSource::Payroll(1, chika))
            .oracle_rate,
        0
    );

    s.client.record_payout(&payout(&s, 7, CBN, 15_900_000_000));
    assert_eq!(s.client.receipt(&ReceiptSource::Payout(7)).oracle_rate, CBN);
}

#[test]
fn a_reference_rate_far_from_the_oracle_is_refused() {
    let s = setup();
    let ada = add_human(&s, 10_000, 1);
    // A "CBN rate" 6% above the oracle, with a quote close to it.
    let reference = CBN * 106 / 100;
    let legs = vec![&s.env, leg(&s, ada, 100 * USDC, 10_000, 1, 16_800_000)];
    assert_eq!(
        s.client
            .try_run_payroll(&1, &0, &legs, &reference, &20_261_215),
        Err(Ok(Error::ReferenceOffOracle))
    );
    assert_eq!(s.token.balance(&s.treasury), 10_000 * USDC);
    assert_eq!(
        s.client
            .try_record_payout(&payout(&s, 7, reference, reference)),
        Err(Ok(Error::ReferenceOffOracle))
    );
    // 4.9% is inside the band.
    let near = CBN * 1049 / 1000;
    s.client.record_payout(&payout(&s, 8, near, CBN));
}

#[test]
fn a_quote_far_from_the_oracle_is_refused_in_either_direction() {
    let s = setup();
    let ada = add_human(&s, 10_000, 1);
    // 100 USDC for 1500 NGN per USD: 6.25% fewer naira than the oracle.
    let low = vec![&s.env, leg(&s, ada, 100 * USDC, 10_000, 1, 15_000_000)];
    assert_eq!(
        s.client.try_run_payroll(&1, &0, &low, &CBN, &20_261_215),
        Err(Ok(Error::RateOffOracle))
    );
    // And far more naira than the oracle is refused too: the inputs are wrong.
    assert_eq!(
        s.client
            .try_record_payout(&payout(&s, 7, CBN, 17_000_000_000)),
        Err(Ok(Error::RateOffOracle))
    );
    assert_eq!(s.client.reserves().open_receipts, 0);
}

#[test]
fn a_stale_or_missing_price_stops_naira_legs_but_not_usdc_legs() {
    let s = setup();
    let ada = add_human(&s, 10_000, 1);
    let chika = add_human(&s, 0, 2);
    s.env.ledger().set_timestamp(NOW + 3_601);
    assert_eq!(s.client.try_oracle_rate(), Err(Ok(Error::OracleStale)));
    let naira = vec![&s.env, leg(&s, ada, 100 * USDC, 10_000, 1, 15_802_500)];
    assert_eq!(
        s.client.try_run_payroll(&1, &0, &naira, &CBN, &20_261_215),
        Err(Ok(Error::OracleStale))
    );
    assert_eq!(
        s.client.try_record_payout(&payout(&s, 7, CBN, CBN)),
        Err(Ok(Error::OracleStale))
    );
    // A run with no naira leg needs no oracle.
    let usdc_only = vec![&s.env, leg(&s, chika, 100 * USDC, 0, 2, 0)];
    s.client.run_payroll(&2, &0, &usdc_only, &CBN, &20_261_215);

    // A fresh naira price alone is not enough: the USDC price is stale too.
    s.feeds
        .ngn
        .set_price(&ngn_asset(&s.env), &usd_per_naira(CBN), &(NOW + 3_601));
    assert_eq!(s.client.try_oracle_rate(), Err(Ok(Error::OracleStale)));
    s.feeds
        .usdc
        .set_price(&usdc_asset(&s.env), &ONE, &(NOW + 3_601));
    s.client.run_payroll(&1, &0, &naira, &CBN, &20_261_215);
}

#[test]
fn an_oracle_that_fails_reads_as_unavailable() {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let mut guard = feeds(&env, CBN).guard;
    // A feed with no price for this asset, and an address with no contract behind it.
    guard.usdc.asset = OracleAsset::Other(symbol_short!("XAU"));
    let id = env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            Address::generate(&env),
            sac.address(),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            50u32,
            guard.clone(),
        ),
    );
    let client = PaylineRegistryClient::new(&env, &id);
    assert_eq!(client.try_oracle_rate(), Err(Ok(Error::OracleUnavailable)));

    guard.usdc.contract = Address::generate(&env);
    let id = env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            Address::generate(&env),
            sac.address(),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            50u32,
            guard,
        ),
    );
    let client = PaylineRegistryClient::new(&env, &id);
    assert_eq!(client.try_oracle_rate(), Err(Ok(Error::OracleUnavailable)));
}

#[test]
#[should_panic]
fn a_guard_reading_one_feed_twice_is_refused() {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let mut guard = feeds(&env, CBN).guard;
    guard.usdc = guard.ngn.clone();
    env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            Address::generate(&env),
            sac.address(),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            50u32,
            guard,
        ),
    );
}

#[test]
fn reserves_follow_every_open_naira_leg() {
    let s = setup();
    let empty = s.client.reserves();
    assert_eq!(empty.anchor, s.anchor);
    assert_eq!(
        (empty.owed_usdc, empty.owed_kobo, empty.open_receipts),
        (0, 0, 0)
    );
    assert!(empty.covered);

    let ada = add_human(&s, 7000, 1);
    let tunde = add_human(&s, 10_000, 2);
    let chika = add_human(&s, 0, 3);
    let legs = vec![
        &s.env,
        leg(&s, ada, 1000 * USDC, 7000, 1, 110_617_500),
        leg(&s, tunde, 500 * USDC, 10_000, 2, 79_012_500),
        leg(&s, chika, 200 * USDC, 0, 3, 0),
    ];
    s.client.run_payroll(&1, &0, &legs, &CBN, &20_261_215);
    let after_run = s.client.reserves();
    assert_eq!(after_run.owed_usdc, 1200 * USDC);
    assert_eq!(after_run.owed_kobo, 110_617_500 + 79_012_500);
    assert_eq!(after_run.open_receipts, 2);
    assert_eq!(after_run.held_usdc, 1200 * USDC);
    assert!(after_run.covered);

    // A single payout: its USDC reached the anchor in the deposit, before the receipt.
    StellarAssetClient::new(&s.env, &s.token.address).mint(&s.anchor, &(100 * USDC));
    let single = payout(&s, 7, CBN, 15_900_000_000);
    s.client.record_payout(&single);
    assert_eq!(s.client.reserves().owed_usdc, 1300 * USDC);
    assert_eq!(s.client.reserves().open_receipts, 3);

    // Bank paid one leg, another was refunded: both stop being owed.
    s.client.mark_bank_paid(
        &ReceiptSource::Payroll(1, ada),
        &String::from_str(&s.env, "NB-1"),
    );
    s.client.mark_refunded(
        &ReceiptSource::Payout(7),
        &BytesN::from_array(&s.env, &[2; 32]),
    );
    let later = s.client.reserves();
    assert_eq!(later.owed_usdc, 500 * USDC);
    assert_eq!(later.owed_kobo, 79_012_500);
    assert_eq!(later.open_receipts, 1);

    // If the anchor moved its USDC away, anyone can see the shortfall.
    s.token
        .transfer(&s.anchor, Address::generate(&s.env), &(1000 * USDC));
    let short = s.client.reserves();
    assert_eq!(short.held_usdc, 300 * USDC);
    assert!(!short.covered);

    s.client.mark_bank_paid(
        &ReceiptSource::Payroll(1, tunde),
        &String::from_str(&s.env, "NB-2"),
    );
    let done = s.client.reserves();
    assert_eq!(
        (done.owed_usdc, done.owed_kobo, done.open_receipts),
        (0, 0, 0)
    );
    assert!(done.covered);
}

#[test]
fn a_price_dated_more_than_five_minutes_ahead_is_refused() {
    let s = setup();
    s.env.ledger().set_timestamp(NOW + 1_000);
    s.feeds
        .ngn
        .set_price(&ngn_asset(&s.env), &usd_per_naira(CBN), &(NOW + 1_000));
    // The ledger is then behind the price: by 300 seconds is clock skew.
    s.env.ledger().set_timestamp(NOW + 700);
    assert!(s.client.try_oracle_rate().is_ok());
    s.env.ledger().set_timestamp(NOW + 699);
    assert_eq!(s.client.try_oracle_rate(), Err(Ok(Error::OracleFromFuture)));
}

#[test]
fn a_guard_wider_than_twenty_percent_is_refused() {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let deploy = |drift: u32, gap: u32| {
        let mut guard = feeds(&env, CBN).guard;
        guard.max_reference_drift_bps = drift;
        guard.max_executed_gap_bps = gap;
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            env.register(
                PaylineRegistry,
                (
                    Address::generate(&env),
                    Address::generate(&env),
                    sac.address(),
                    Address::generate(&env),
                    Address::generate(&env),
                    Address::generate(&env),
                    50u32,
                    guard,
                ),
            )
        }))
        .is_ok()
    };
    assert!(deploy(2_000, 2_000));
    assert!(!deploy(2_001, 300));
    assert!(!deploy(300, 2_001));
    assert!(!deploy(10_000, 10_000));
}
