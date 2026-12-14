extern crate std;

use super::*;
use soroban_sdk::{testutils::Address as _, token::StellarAssetClient, vec, Env};

#[test]
fn pays_every_leg_and_aggregates_naira_to_anchor() {
    let env = Env::default();
    env.mock_all_auths();

    let issuer = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(issuer);
    let token = sac.address();
    let treasury = Address::generate(&env);
    let anchor = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&treasury, &10_000_000_000);

    let a = Address::generate(&env);
    let b = Address::generate(&env);
    let legs = vec![
        &env,
        Leg {
            wallet: a.clone(),
            usdc_leg: 3_000_000_000,
            naira_leg_usdc: 7_000_000_000,
            ngn_out: 110_617_500,
        },
        Leg {
            wallet: b.clone(),
            usdc_leg: 0,
            naira_leg_usdc: 0,
            ngn_out: 0,
        },
    ];

    let id = env.register(PayrollBench, ());
    let client = PayrollBenchClient::new(&env, &id);
    assert_eq!(
        client.run(&token, &treasury, &anchor, &1, &15_802_500_000, &legs),
        2
    );

    let balances = soroban_sdk::token::Client::new(&env, &token);
    assert_eq!(balances.balance(&a), 3_000_000_000);
    assert_eq!(balances.balance(&b), 0);
    assert_eq!(balances.balance(&anchor), 7_000_000_000);
    assert_eq!(balances.balance(&treasury), 0);
}

#[test]
#[should_panic]
fn refuses_to_overwrite_a_receipt() {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let token = sac.address();
    let treasury = Address::generate(&env);
    StellarAssetClient::new(&env, &token).mint(&treasury, &10);
    let legs = vec![
        &env,
        Leg {
            wallet: Address::generate(&env),
            usdc_leg: 1,
            naira_leg_usdc: 0,
            ngn_out: 0,
        },
    ];
    let id = env.register(PayrollBench, ());
    let client = PayrollBenchClient::new(&env, &id);
    let anchor = Address::generate(&env);
    client.run(&token, &treasury, &anchor, &7, &1, &legs);
    client.run(&token, &treasury, &anchor, &7, &1, &legs);
}
