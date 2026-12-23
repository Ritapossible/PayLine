extern crate std;

use super::*;
use crate::poseidon::{u256, Poseidon};
use soroban_sdk::{
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::StellarAssetClient,
    vec, Env, IntoVal,
};

const USDC: i128 = 10_000_000;
const CBN: i128 = 16_000_000_000;

struct Setup<'a> {
    env: Env,
    client: PaylineRegistryClient<'a>,
    settler: Address,
    treasury: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    env.mock_all_auths();
    let sac = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let treasury = Address::generate(&env);
    let settler = Address::generate(&env);
    StellarAssetClient::new(&env, &sac.address()).mint(&treasury, &(10_000 * USDC));
    let id = env.register(
        PaylineRegistry,
        (
            Address::generate(&env),
            sac.address(),
            Address::generate(&env),
            settler.clone(),
            Address::generate(&env),
            50u32,
            crate::test_oracle::feeds(&env, CBN).guard,
        ),
    );
    let client = PaylineRegistryClient::new(&env, &id);
    Setup {
        env,
        client,
        settler,
        treasury,
    }
}

fn hex(env: &Env, h: &str) -> U256 {
    let h = h.trim_start_matches("0x");
    let mut limbs = [0u64; 4];
    for (i, l) in limbs.iter_mut().enumerate() {
        *l = u64::from_str_radix(&h[i * 16..i * 16 + 16], 16).unwrap();
    }
    u256(env, &limbs)
}

fn n(env: &Env, v: u64) -> U256 {
    U256::from_u32(env, 0).add(&U256::from_parts(env, 0, 0, 0, v))
}

/// A single payout receipt, marked paid by the bank.
fn paid_payout(s: &Setup, id: u64) -> ReceiptSource {
    s.client.record_payout(&PayoutRecord {
        payout_id: id,
        bank_ref: BytesN::from_array(&s.env, &[7; 32]),
        usdc_paid: 100 * USDC,
        ngn_out: 15_802_500,
        reference_rate: CBN,
        reference_date: 20_261_215,
        fee_usdc: USDC / 2,
        quote_id: String::from_str(&s.env, "qt_9"),
        deposit_tx: crate::test::deposit_tx(&s.env, id),
    });
    let source = ReceiptSource::Payout(id);
    s.client
        .mark_bank_paid(&source, &String::from_str(&s.env, "NIP-1"));
    source
}

#[test]
fn poseidon_matches_circomlib() {
    let env = Env::default();
    let p = Poseidon::new(&env);
    // circomlib Poseidon([1, 2]), the reference known answer.
    assert_eq!(
        p.hash2(&n(&env, 1), &n(&env, 2)),
        hex(
            &env,
            "115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a"
        )
    );
}

#[test]
fn tree_zeros_are_poseidon_of_the_level_below() {
    let env = Env::default();
    let p = Poseidon::new(&env);
    let mut z = n(&env, 0);
    for level in 0..=TREE_DEPTH as usize {
        let got = u256(&env, &zk::ZEROS[level]);
        if got != z {
            // Prints the table to paste into zk_zeros.in when the depth changes.
            let mut lines = std::vec::Vec::new();
            let mut v = n(&env, 0);
            for _ in 0..=TREE_DEPTH {
                let b = v.to_be_bytes().to_buffer::<32>();
                let s = b.as_slice();
                let w = |i: usize| u64::from_be_bytes(s[i..i + 8].try_into().unwrap());
                lines.push(std::format!(
                    "    [0x{:016x}, 0x{:016x}, 0x{:016x}, 0x{:016x}],",
                    w(0),
                    w(8),
                    w(16),
                    w(24)
                ));
                v = p.hash2(&v, &v);
            }
            panic!(
                "ZEROS[{level}] is wrong; expected:\n[\n{}\n]",
                lines.join("\n")
            );
        }
        z = p.hash2(&z, &z);
    }
}

#[test]
fn an_empty_tree_has_the_empty_root() {
    let s = setup();
    let (root, size) = s.client.receipt_tree();
    assert_eq!(size, 0);
    assert_eq!(root, u256(&s.env, &zk::ZEROS[TREE_DEPTH as usize]));
}

#[test]
fn a_paid_payout_is_committed_once_and_its_path_reaches_the_root() {
    let s = setup();
    let p = Poseidon::new(&s.env);
    let holder = n(&s.env, 1234);
    let mut indexes = std::vec::Vec::new();
    for id in 1..=3u64 {
        let source = paid_payout(&s, id);
        indexes.push(s.client.commit_receipt(&source, &holder));
        assert_eq!(s.client.receipt_commitment(&source), Some(id as u32 - 1));
        assert_eq!(
            s.client.try_commit_receipt(&source, &holder),
            Err(Ok(Error::AlreadyCommitted))
        );
    }
    assert_eq!(indexes, std::vec![0, 1, 2]);

    let (root, size) = s.client.receipt_tree();
    assert_eq!(size, 3);
    assert!(s.client.is_known_root(&root));
    for index in 0..3u32 {
        let (leaf, siblings, path_root) = s.client.receipt_path(&index);
        assert_eq!(path_root, root);
        let receipt = s.client.receipt(&ReceiptSource::Payout(index as u64 + 1));
        assert_eq!(
            leaf,
            zk::receipt_leaf(&s.env, &p, &receipt, &holder).unwrap()
        );
        let mut h = leaf;
        let mut i = index;
        for sibling in siblings.iter() {
            h = if i & 1 == 0 {
                p.hash2(&h, &sibling)
            } else {
                p.hash2(&sibling, &h)
            };
            i >>= 1;
        }
        assert_eq!(h, root);
    }
    // Older roots stay valid; unknown ones are not.
    assert!(!s.client.is_known_root(&n(&s.env, 99)));
    assert_eq!(
        s.client.try_receipt_path(&3),
        Err(Ok(Error::ReceiptNotFound))
    );
}

#[test]
fn only_paid_receipts_can_be_committed() {
    let s = setup();
    s.client.record_payout(&PayoutRecord {
        payout_id: 5,
        bank_ref: BytesN::from_array(&s.env, &[7; 32]),
        usdc_paid: 100 * USDC,
        ngn_out: 15_802_500,
        reference_rate: CBN,
        reference_date: 20_261_215,
        fee_usdc: USDC / 2,
        quote_id: String::from_str(&s.env, "qt_9"),
        deposit_tx: crate::test::deposit_tx(&s.env, 5),
    });
    let source = ReceiptSource::Payout(5);
    let holder = n(&s.env, 1);
    // Settled but not yet paid by the bank.
    assert_eq!(
        s.client.try_commit_receipt(&source, &holder),
        Err(Ok(Error::ReceiptNotPaid))
    );
    // Refunded never becomes committable.
    s.client
        .mark_refunded(&source, &BytesN::from_array(&s.env, &[2; 32]));
    assert_eq!(
        s.client.try_commit_receipt(&source, &holder),
        Err(Ok(Error::ReceiptNotPaid))
    );
    assert_eq!(
        s.client
            .try_commit_receipt(&ReceiptSource::Payout(6), &holder),
        Err(Ok(Error::ReceiptNotFound))
    );
}

#[test]
fn holder_must_be_a_non_zero_field_element() {
    let s = setup();
    let source = paid_payout(&s, 1);
    assert_eq!(
        s.client.try_commit_receipt(&source, &n(&s.env, 0)),
        Err(Ok(Error::InvalidField))
    );
    assert_eq!(
        s.client
            .try_commit_receipt(&source, &poseidon::modulus(&s.env)),
        Err(Ok(Error::InvalidField))
    );
}

#[test]
fn committing_leaves_the_receipt_unchanged() {
    let s = setup();
    let source = paid_payout(&s, 1);
    let before = s.client.receipt(&source);
    s.client.commit_receipt(&source, &n(&s.env, 1));
    assert_eq!(s.client.receipt(&source), before);
    // The bank outcome is still final.
    assert_eq!(
        s.client
            .try_mark_refunded(&source, &BytesN::from_array(&s.env, &[2; 32])),
        Err(Ok(Error::ReceiptFinal))
    );
}

#[test]
fn only_the_settler_commits_a_payout_and_only_the_owner_a_payroll_leg() {
    let s = setup();
    let source = paid_payout(&s, 1);
    let holder = n(&s.env, 1);
    let stranger = Address::generate(&s.env);
    s.env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "commit_receipt",
            args: (source.clone(), holder.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert!(s.client.try_commit_receipt(&source, &holder).is_err());
    s.env.mock_auths(&[MockAuth {
        address: &s.settler,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "commit_receipt",
            args: (source.clone(), holder.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(s.client.commit_receipt(&source, &holder), 0);

    // A payroll leg paid all in USDC is final at once; only its owner commits it.
    s.env.mock_all_auths();
    let owner = Address::generate(&s.env);
    let wallet = Address::generate(&s.env);
    let payee = s
        .client
        .invite_payee(&s.treasury, &owner, &PayeeKind::Human, &None);
    s.client.accept_invite(
        &payee,
        &Destination {
            naira_bps: 0,
            usdc_wallet: wallet.clone(),
            bank_ref: BytesN::from_array(&s.env, &[3; 32]),
        },
    );
    let legs = vec![
        &s.env,
        PayrollLeg {
            payee_id: payee,
            gross_usdc: 200 * USDC,
            expected_naira_bps: 0,
            expected_bank_ref: BytesN::from_array(&s.env, &[3; 32]),
            expected_usdc_wallet: wallet.clone(),
            ngn_out: 0,
            quote_id: String::from_str(&s.env, ""),
        },
    ];
    s.client
        .run_payroll(&s.treasury, &1, &0, &legs, &CBN, &20_261_215);
    let leg = ReceiptSource::Payroll(1, payee);
    for who in [&s.settler, &stranger] {
        s.env.mock_auths(&[MockAuth {
            address: who,
            invoke: &MockAuthInvoke {
                contract: &s.client.address,
                fn_name: "commit_receipt",
                args: (leg.clone(), holder.clone()).into_val(&s.env),
                sub_invokes: &[],
            },
        }]);
        assert!(s.client.try_commit_receipt(&leg, &holder).is_err());
    }
    s.env.mock_auths(&[MockAuth {
        address: &owner,
        invoke: &MockAuthInvoke {
            contract: &s.client.address,
            fn_name: "commit_receipt",
            args: (leg.clone(), holder.clone()).into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    assert_eq!(s.client.commit_receipt(&leg, &holder), 1);
}

#[test]
fn a_commit_fits_in_one_transaction() {
    let s = setup();
    let source = paid_payout(&s, 1);
    s.env.cost_estimate().budget().reset_default();
    s.client.commit_receipt(&source, &n(&s.env, 1));
    let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("commit_receipt cpu instructions: {cpu}");
    assert!(cpu < 100_000_000, "commit used {cpu} instructions");
}

/// The same receipt and holder as `packages/zk/test/poseidon.test.ts`, so the
/// TypeScript leaf, the circuit's leaf and the contract's leaf stay identical.
#[test]
fn leaf_matches_the_typescript_vector() {
    let env = Env::default();
    let p = Poseidon::new(&env);
    let receipt = Receipt {
        source: ReceiptSource::Payout(7),
        usdc_wallet: None,
        bank_ref: Some(BytesN::from_array(&env, &[7; 32])),
        gross_usdc: 1_000_000_000,
        usdc_leg: 0,
        naira_leg_usdc: 1_000_000_000,
        ngn_out: 15_802_500,
        executed_rate: 15_802_500_000,
        reference_rate: 16_000_000_000,
        reference_date: 20_261_215,
        gap_bps: 123,
        oracle_rate: 16_000_000_000,
        fee_usdc: 5_000_000,
        quote_id: String::from_str(&env, "qt_1"),
        status: ReceiptStatus::Paid,
        bank_reference: None,
        refund_tx: None,
        ledger: 42,
    };
    // holder = Poseidon(5, "payline-holder")
    let holder = p.hash2(
        &n(&env, 5),
        &U256::from_parts(&env, 0, 0, 0x7061_796c_696e, 0x652d_686f_6c64_6572),
    );
    let leaf = zk::receipt_leaf(&env, &p, &receipt, &holder).unwrap();
    let b = leaf.to_be_bytes().to_buffer::<32>();
    std::println!(
        "leaf=0x{}",
        b.as_slice()
            .iter()
            .map(|x| std::format!("{x:02x}"))
            .collect::<std::string::String>()
    );
    assert_eq!(
        leaf,
        hex(
            &env,
            "1eafef97a7794b1fe844e25e0ba451a3d9fd5d26e1e98c1712716d18884b9858"
        )
    );
}

/// The receipt zk_fixture.rs proves: paid_payout(7), committed alone with secret 5.
fn proved_receipt(s: &Setup) -> (ReceiptProof, ReceiptClaim) {
    let source = paid_payout(s, 7);
    let p = Poseidon::new(&s.env);
    let holder = p.hash2(
        &n(&s.env, 5),
        &U256::from_parts(&s.env, 0, 0, 0x7061_796c_696e, 0x652d_686f_6c64_6572),
    );
    s.client.commit_receipt(&source, &holder);
    let (root, _) = s.client.receipt_tree();
    assert_eq!(root, hex(&s.env, zk_fixture::ROOT));
    let proof = ReceiptProof {
        a: BytesN::from_array(&s.env, &zk_fixture::PROOF_A),
        b: BytesN::from_array(&s.env, &zk_fixture::PROOF_B),
        c: BytesN::from_array(&s.env, &zk_fixture::PROOF_C),
    };
    let claim = ReceiptClaim {
        root,
        rate_min: 15_000_000_000,
        rate_max: 16_000_000_000,
        reference_date: 20_261_215,
        max_gap_bps: 150,
        max_fee_usdc: 5_000_000,
        ngn_min: 15_000_000,
        ngn_max: 16_000_000,
        context: n(&s.env, 42),
        receipt_tag: hex(&s.env, zk_fixture::RECEIPT_TAG),
    };
    (proof, claim)
}

#[test]
fn a_real_proof_of_a_committed_receipt_verifies() {
    let s = setup();
    let (proof, claim) = proved_receipt(&s);
    s.env.cost_estimate().budget().reset_default();
    assert!(s.client.verify_receipt_proof(&proof, &claim));
    let cpu = s.env.cost_estimate().budget().cpu_instruction_cost();
    std::println!("verify_receipt_proof cpu instructions: {cpu}");
    assert!(cpu < 100_000_000);
}

#[test]
fn a_proof_is_refused_for_any_other_claim() {
    let s = setup();
    let (proof, claim) = proved_receipt(&s);
    let refused = |c: ReceiptClaim| assert!(!s.client.verify_receipt_proof(&proof, &c));
    refused(ReceiptClaim {
        ngn_min: 15_000_001,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        ngn_max: 15_900_000,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        rate_min: 15_000_000_001,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        reference_date: 20_261_216,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        max_gap_bps: 149,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        max_fee_usdc: 5_000_001,
        ..claim.clone()
    });
    refused(ReceiptClaim {
        context: n(&s.env, 43),
        ..claim.clone()
    });
    refused(ReceiptClaim {
        receipt_tag: n(&s.env, 1),
        ..claim.clone()
    });
    // A bound written as a field element plus the modulus is the same number to the
    // circuit, but the contract refuses the second spelling.
    refused(ReceiptClaim {
        context: n(&s.env, 42).add(&poseidon::modulus(&s.env)),
        ..claim.clone()
    });
}

#[test]
fn a_proof_is_refused_against_a_root_the_contract_never_produced() {
    let s = setup();
    let (proof, claim) = proved_receipt(&s);
    assert!(!s.client.verify_receipt_proof(
        &proof,
        &ReceiptClaim {
            root: n(&s.env, 1),
            ..claim
        }
    ));
}

#[test]
fn a_tampered_proof_is_refused() {
    let s = setup();
    let (proof, claim) = proved_receipt(&s);
    // Swapped points are still valid curve points, so this reaches the pairing check.
    let swapped = ReceiptProof {
        a: proof.c.clone(),
        b: proof.b.clone(),
        c: proof.a.clone(),
    };
    assert!(!s.client.verify_receipt_proof(&swapped, &claim));
    // A changed byte is not on the curve any more: the call fails rather than answering true.
    let mut a = proof.a.to_array();
    a[63] ^= 1;
    let bent = ReceiptProof {
        a: BytesN::from_array(&s.env, &a),
        ..proof.clone()
    };
    assert!(!matches!(
        s.client.try_verify_receipt_proof(&bent, &claim),
        Ok(Ok(true))
    ));
}

#[test]
fn a_root_stays_valid_after_more_receipts_are_committed() {
    let s = setup();
    let (proof, claim) = proved_receipt(&s);
    let later = paid_payout(&s, 8);
    s.client.commit_receipt(&later, &n(&s.env, 9));
    assert_ne!(s.client.receipt_tree().0, claim.root);
    assert!(s.client.verify_receipt_proof(&proof, &claim));
}
