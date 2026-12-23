//! `run_payroll` at `MAX_LEGS`, run for real (payees, destinations, the oracle
//! guard, receipts, USDC transfers, the run record and what the anchor owes)
//! and checked against the network's per-transaction limits.
//!
//! `Env::default()` already makes any invocation over Stellar mainnet's limits
//! panic (soroban-sdk's snapshot of them). These tests also assert headroom
//! against those limits and print what they measured (`cargo test
//! test_budget -- --nocapture`).
//!
//! What they don't cover: the contract is registered natively, so the Wasm VM's
//! own instructions are not counted (an `#[ignore]`d test below runs the built
//! Wasm when `PAYLINE_REGISTRY_WASM` points at it), and the treasury here is a
//! plain address, so a smart-account treasury's `__check_auth` and its
//! spending-limit policy (one call per USDC transfer) come on top.
extern crate std;

use super::*;
use crate::test_oracle::feeds;
use soroban_sdk::{
    testutils::{
        cost_estimate::{InvocationResourceLimits, NetworkInvocationResourceLimits},
        Address as _,
    },
    token::StellarAssetClient,
    xdr::{
        InvokeContractArgs, Limits, ScVal, SorobanAuthorizedFunction, SorobanAuthorizedInvocation,
        VecM, WriteXdr,
    },
    Env, IntoVal, TryFromVal, Val,
};

const USDC: i128 = 10_000_000;
const CBN: i128 = 16_000_000_000;
/// 1% under the CBN rate, inside the guard's band.
const QUOTE_RATE: i128 = 15_840_000_000;
/// Stellar's per-transaction size limit (`tx_max_size_bytes`, mainnet and testnet).
const TX_MAX_SIZE_BYTES: usize = 132_096;
/// A real quote id is 29 characters (`qt_` and a 26-character ULID).
const QUOTE_ID: &str = "qt_01MAC45QWWB72ZHYXNCQ1ZAS3W";

struct Run {
    env: Env,
    client: PaylineRegistryClient<'static>,
    token: Address,
    treasury: Address,
    anchor: Address,
    fee_to: Address,
}

fn setup(env: Env) -> Run {
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let treasury = Address::generate(&env);
    let anchor = Address::generate(&env);
    let fee_to = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(1_000_000 * USDC));
    let guard = feeds(&env, CBN).guard;
    let id = env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            sac.address(),
            anchor.clone(),
            Address::generate(&env),
            fee_to.clone(),
            50u32,
            guard,
        ),
    );
    Run {
        client: PaylineRegistryClient::new(&env, &id),
        token: sac.address(),
        env,
        treasury,
        anchor,
        fee_to,
    }
}

/// `MAX_LEGS` accepted payees with `split(i)` basis points to naira, and their legs.
fn legs(r: &Run, split: impl Fn(u32) -> u32) -> Vec<PayrollLeg> {
    let env = &r.env;
    let mut legs = Vec::new(env);
    for i in 0..MAX_LEGS {
        let bps = split(i);
        let wallet = Address::generate(env);
        let mut bank = [0u8; 32];
        bank[..4].copy_from_slice(&i.to_be_bytes());
        bank[4] = 1;
        let bank_ref = BytesN::from_array(env, &bank);
        let id = r.client.invite_payee(
            &r.treasury,
            &Address::generate(env),
            &PayeeKind::Human,
            &None,
        );
        r.client.accept_invite(
            &id,
            &Destination {
                naira_bps: bps,
                usdc_wallet: wallet.clone(),
                bank_ref: bank_ref.clone(),
            },
        );
        // Different amounts per leg, about 1,000 USDC each.
        let gross = 1_000 * USDC + i as i128 * 12_345_678;
        let (naira, _) = math::split(gross, bps).unwrap();
        let ngn_out = naira * QUOTE_RATE / 1_000_000_000_000;
        legs.push_back(PayrollLeg {
            payee_id: id,
            gross_usdc: gross,
            expected_naira_bps: bps,
            expected_bank_ref: bank_ref,
            expected_usdc_wallet: wallet,
            ngn_out,
            quote_id: String::from_str(env, if naira > 0 { QUOTE_ID } else { "" }),
        });
    }
    legs
}

fn scval<V: IntoVal<Env, Val>>(env: &Env, v: V) -> ScVal {
    ScVal::try_from_val(env, &v.into_val(env)).unwrap()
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

/// An upper estimate of the transaction's size: the call's arguments, the
/// treasury's auth tree (the arguments again, plus one transfer per USDC
/// movement), a ledger key per footprint entry, and the envelope.
fn tx_size_estimate(r: &Run, legs: &Vec<PayrollLeg>, footprint_entries: u32) -> usize {
    let env = &r.env;
    let args = std::vec![
        scval(env, r.treasury.clone()),
        scval(env, 1u64),
        scval(env, 0u32),
        scval(env, legs.clone()),
        scval(env, CBN),
        scval(env, 20_261_231u32)
    ];
    let mut subs = std::vec::Vec::new();
    let mut naira_total = 0i128;
    let mut fee_total = 0i128;
    for leg in legs.iter() {
        let (naira, usdc) = math::split(leg.gross_usdc, leg.expected_naira_bps).unwrap();
        naira_total += naira;
        fee_total += math::fee(leg.gross_usdc, 50).unwrap();
        if usdc > 0 {
            subs.push((leg.expected_usdc_wallet.clone(), usdc));
        }
    }
    subs.push((r.anchor.clone(), naira_total));
    subs.push((r.fee_to.clone(), fee_total));
    let transfers = subs
        .into_iter()
        .map(|(to, amount)| {
            invocation(
                &r.token,
                "transfer",
                std::vec![
                    scval(env, r.treasury.clone()),
                    scval(env, to),
                    scval(env, amount)
                ],
                std::vec![],
            )
        })
        .collect();
    let root = invocation(&r.client.address, "run_payroll", args.clone(), transfers);
    let call = InvokeContractArgs {
        contract_address: (&r.client.address).into(),
        function_name: "run_payroll".try_into().unwrap(),
        args: args.try_into().unwrap(),
    };
    let call_bytes = call.to_xdr(Limits::none()).unwrap().len();
    let auth_bytes = root.to_xdr(Limits::none()).unwrap().len();
    // A contract-data ledger key is at most about 100 bytes here (a 36-byte
    // address, a short key, the durability); 1 KB covers the envelope,
    // the auth entry's credentials and signatures, and the resource fields.
    call_bytes + auth_bytes + footprint_entries as usize * 100 + 1_024
}

fn measure(name: &str, split: impl Fn(u32) -> u32) {
    let r = setup(Env::default());
    let legs = legs(&r, split);
    // The host budget counts from the start of the test (the 100 setup calls
    // above), so lift it for the run. The run itself is still held to the
    // network's per-invocation limits by `Env::default()`, and to 85% of
    // them by the asserts below, from the metered resources of this one call.
    r.env.cost_estimate().budget().reset_unlimited();
    let spent = r
        .client
        .run_payroll(&r.treasury, &1, &0, &legs, &CBN, &20_261_231u32);
    let used = r.env.cost_estimate().resources();
    assert!(spent > 0);
    assert_eq!(r.client.run(&r.treasury, &1, &0), Some(MAX_LEGS));
    let limit = InvocationResourceLimits::mainnet();
    let footprint = used.memory_read_entries + used.disk_read_entries;
    let tx_bytes = tx_size_estimate(&r, &legs, footprint);
    std::println!(
        "{name}: {MAX_LEGS} legs | instructions {} / {} | mem {} / {} | ledger entries {} / {} | \
         write entries {} / {} | write bytes {} / {} | disk read entries {} / {} | \
         disk read bytes {} / {} | event bytes {} / {} | tx size (est.) {} / {}",
        used.instructions,
        limit.instructions,
        used.mem_bytes,
        limit.mem_bytes,
        footprint,
        limit.ledger_entries,
        used.write_entries,
        limit.write_entries,
        used.write_bytes,
        limit.write_bytes,
        used.disk_read_entries,
        limit.disk_read_entries,
        used.disk_read_bytes,
        limit.disk_read_bytes,
        used.contract_events_size_bytes,
        limit.contract_events_size_bytes,
        tx_bytes,
        TX_MAX_SIZE_BYTES,
    );
    // Headroom: every metered resource under 85% of its limit. The event
    // budget is the tightest (one USDC transfer event per leg).
    let under = |used: i64, max: i64, what: &str| {
        assert!(
            used * 100 <= max * 85,
            "{name}: {what} {used} is over 85% of {max}"
        );
    };
    under(used.instructions, limit.instructions, "instructions");
    under(used.mem_bytes, limit.mem_bytes, "memory");
    under(
        footprint as i64,
        limit.ledger_entries as i64,
        "ledger entries",
    );
    under(
        used.write_entries as i64,
        limit.write_entries as i64,
        "write entries",
    );
    under(
        used.write_bytes as i64,
        limit.write_bytes as i64,
        "write bytes",
    );
    under(
        used.disk_read_entries as i64,
        limit.disk_read_entries as i64,
        "disk reads",
    );
    under(
        used.disk_read_bytes as i64,
        limit.disk_read_bytes as i64,
        "disk read bytes",
    );
    under(
        used.contract_events_size_bytes as i64,
        limit.contract_events_size_bytes as i64,
        "event bytes",
    );
    under(
        tx_bytes as i64,
        TX_MAX_SIZE_BYTES as i64,
        "transaction size",
    );
}

/// The worst case: every leg pays both a USDC wallet and the anchor, so every
/// leg makes a transfer (and an event) and writes a full naira receipt.
#[test]
fn fifty_split_legs_fit_one_transaction() {
    measure("every leg split 50/50", |_| 5_000);
}

/// A realistic mix: all-USDC, 50%, 70% and all-naira payees.
#[test]
fn fifty_mixed_legs_fit_one_transaction() {
    measure("mixed legs", |i| {
        [0, 5_000, 7_000, 10_000][(i % 4) as usize]
    });
}

/// The same worst case with the built Wasm, so the VM's own instructions
/// count too. Build it first (`stellar contract build`, or
/// `cargo build --release --target wasm32v1-none -p payline-registry`), then:
/// `PAYLINE_REGISTRY_WASM=target/wasm32v1-none/release/payline_registry.wasm
///  cargo test -p payline-registry wasm_fifty -- --ignored --nocapture`
#[test]
#[ignore]
fn wasm_fifty_split_legs_fit_one_transaction() {
    let path = std::env::var("PAYLINE_REGISTRY_WASM").expect("set PAYLINE_REGISTRY_WASM");
    let wasm = std::fs::read(path).unwrap();
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let treasury = Address::generate(&env);
    let anchor = Address::generate(&env);
    let fee_to = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(1_000_000 * USDC));
    let guard = feeds(&env, CBN).guard;
    let id = env.register(
        wasm.as_slice(),
        (
            Address::generate(&env),
            sac.address(),
            anchor.clone(),
            Address::generate(&env),
            fee_to.clone(),
            50u32,
            guard,
        ),
    );
    let r = Run {
        client: PaylineRegistryClient::new(&env, &id),
        token: sac.address(),
        env,
        treasury,
        anchor,
        fee_to,
    };
    let legs = legs(&r, |_| 5_000);
    r.env.cost_estimate().budget().reset_unlimited();
    r.client
        .run_payroll(&r.treasury, &1, &0, &legs, &CBN, &20_261_231u32);
    let used = r.env.cost_estimate().resources();
    let limit = InvocationResourceLimits::mainnet();
    std::println!(
        "wasm, every leg split: instructions {} / {} | mem {} / {} | event bytes {} / {} | write bytes {} / {}",
        used.instructions,
        limit.instructions,
        used.mem_bytes,
        limit.mem_bytes,
        used.contract_events_size_bytes,
        limit.contract_events_size_bytes,
        used.write_bytes,
        limit.write_bytes
    );
    assert!(used.instructions * 100 <= limit.instructions * 85);
    assert!(used.contract_events_size_bytes * 100 <= limit.contract_events_size_bytes * 85);
}
