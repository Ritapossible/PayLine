extern crate std;

use super::*;
use soroban_sdk::{
    symbol_short,
    testutils::{Address as _, Ledger, MockAuth, MockAuthInvoke},
    vec, Env, IntoVal,
};

fn ngn(env: &Env) -> Asset {
    Asset::Other(Symbol::new(env, "NGN"))
}

fn setup<'a>() -> (Env, RateFeedClient<'a>, Address) {
    let env = Env::default();
    env.ledger().set_timestamp(1_000_000);
    let publisher = Address::generate(&env);
    let id = env.register(
        RateFeed,
        (
            publisher.clone(),
            Asset::Other(symbol_short!("USD")),
            vec![&env, ngn(&env)],
            14u32,
            300u32,
        ),
    );
    (env.clone(), RateFeedClient::new(&env, &id), publisher)
}

#[test]
fn publishes_and_reads_prices_newest_first() {
    let (env, feed, _) = setup();
    env.mock_all_auths();
    assert_eq!(feed.lastprice(&ngn(&env)), None);
    assert_eq!(feed.prices(&ngn(&env), &5), None);
    assert_eq!(feed.decimals(), 14);
    assert_eq!(feed.resolution(), 300);
    assert_eq!(feed.base(), Asset::Other(symbol_short!("USD")));

    feed.set_price(&ngn(&env), &71_800_000_000, &999_000);
    feed.set_price(&ngn(&env), &71_900_000_000, &999_600);
    assert_eq!(
        feed.lastprice(&ngn(&env)),
        Some(PriceData {
            price: 71_900_000_000,
            timestamp: 999_600
        })
    );
    assert_eq!(
        feed.price(&ngn(&env), &999_000),
        Some(PriceData {
            price: 71_800_000_000,
            timestamp: 999_000
        })
    );
    assert_eq!(feed.price(&ngn(&env), &999_001), None);
    let all = feed.prices(&ngn(&env), &10).unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all.get(0).unwrap().timestamp, 999_600);
    assert_eq!(feed.last_timestamp(), 999_600);
}

#[test]
fn only_the_publisher_can_publish() {
    let (env, feed, publisher) = setup();
    let stranger = Address::generate(&env);
    let args = (ngn(&env), 71_800_000_000i128, 999_000u64);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &feed.address,
            fn_name: "set_price",
            args: args.clone().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(feed.try_set_price(&args.0, &args.1, &args.2).is_err());

    env.mock_auths(&[MockAuth {
        address: &publisher,
        invoke: &MockAuthInvoke {
            contract: &feed.address,
            fn_name: "set_price",
            args: args.clone().into_val(&env),
            sub_invokes: &[],
        },
    }]);
    feed.set_price(&args.0, &args.1, &args.2);
    assert_eq!(feed.lastprice(&ngn(&env)).unwrap().price, 71_800_000_000);
}

#[test]
fn refuses_bad_prices_future_times_and_replays() {
    let (env, feed, _) = setup();
    env.mock_all_auths();
    let usd = Asset::Other(symbol_short!("EUR"));
    assert_eq!(
        feed.try_set_price(&usd, &1, &999_000),
        Err(Ok(FeedError::UnknownAsset))
    );
    assert_eq!(
        feed.try_set_price(&ngn(&env), &0, &999_000),
        Err(Ok(FeedError::InvalidPrice))
    );
    assert_eq!(
        feed.try_set_price(&ngn(&env), &1, &1_000_001),
        Err(Ok(FeedError::InvalidTimestamp))
    );
    feed.set_price(&ngn(&env), &5, &999_000);
    // The same or an older timestamp cannot overwrite the newer price.
    assert_eq!(
        feed.try_set_price(&ngn(&env), &9, &999_000),
        Err(Ok(FeedError::InvalidTimestamp))
    );
    assert_eq!(
        feed.try_set_price(&ngn(&env), &9, &998_000),
        Err(Ok(FeedError::InvalidTimestamp))
    );
    assert_eq!(feed.lastprice(&ngn(&env)).unwrap().price, 5);
}

#[test]
fn keeps_only_the_last_history_prices() {
    let (env, feed, _) = setup();
    env.mock_all_auths();
    for i in 0..(HISTORY + 5) {
        feed.set_price(&ngn(&env), &(100 + i as i128), &(900_000 + i as u64));
    }
    let kept = feed.prices(&ngn(&env), &1000).unwrap();
    assert_eq!(kept.len(), HISTORY);
    assert_eq!(kept.get(0).unwrap().price, 100 + (HISTORY + 4) as i128);
    assert_eq!(kept.get(HISTORY - 1).unwrap().price, 105);
    assert_eq!(feed.price(&ngn(&env), &900_000), None);
}

#[test]
#[should_panic]
fn refuses_a_feed_that_prices_its_base_in_itself() {
    let env = Env::default();
    let publisher = Address::generate(&env);
    let usd = Asset::Other(symbol_short!("USD"));
    env.register(
        RateFeed,
        (publisher, usd.clone(), vec![&env, usd], 14u32, 300u32),
    );
}
