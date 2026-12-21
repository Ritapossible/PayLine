//! Payline registry.
//!
//! - Payees belong to an **owner**. Only the owner can set where their money
//!   goes; the admin, the treasury and an agent's own key cannot.
//! - `run_payroll` pays every leg of up to `MAX_LEGS` payees from the treasury
//!   and writes every receipt in the same call.
//! - Receipts are append-only: amounts and rates are never changed; the
//!   settler can only add the bank outcome once.
//! - There is no upgrade function and no function that changes the config.
//! - Private receipts (`commit_receipt`, `verify_receipt_proof`) only read
//!   receipts: they add a Poseidon Merkle tree of paid receipts beside them
//!   and a Groth16 verifier. See `zk.rs` and `PRIVATE_RECEIPTS.md`.
//! - Every naira rate is checked against two SEP-40 oracles before its
//!   receipt is written (`oracle.rs`, `docs/ORACLE.md`).
//! - The contract keeps what the anchor owes on unconfirmed naira legs, so
//!   anyone can compare it with the anchor's USDC (`reserves`).
#![no_std]

mod math;
mod oracle;
mod poseidon;
mod poseidon_params;
mod types;
mod zk;
mod zk_vk;

use soroban_sdk::{
    contract, contractevent, contractimpl, contracttype, token, Address, BytesN, Env, String, Vec,
    U256,
};

pub use oracle::OraclePrice;
pub use types::{
    Config, Destination, Error, OracleAsset, OracleFeed, OracleRate, Payee, PayeeKind,
    PayoutRecord, PayrollLeg, RateGuard, Receipt, ReceiptClaim, ReceiptProof, ReceiptSource,
    ReceiptStatus, Reserves,
};
pub use zk::TREE_DEPTH;

/// Measured on testnet: 66 legs fit in one call (event budget). 50 leaves headroom.
pub const MAX_LEGS: u32 = 50;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    NextPayeeId,
    Payee(u32),
    Destination(u32),
    Run(u64, u32),
    PayrollReceipt(u64, u32),
    PayoutReceipt(u64),
    // Private-receipt tree. Append-only, like the receipts it hashes.
    /// Number of leaves in the tree.
    TreeSize,
    /// Node at (level, index); level 0 holds the leaves, level TREE_DEPTH the root.
    TreeNode(u32, u32),
    /// Every root the tree has had, so a proof made against an older root still checks.
    KnownRoot(U256),
    /// Leaf index of a committed payroll receipt.
    CommittedPayroll(u64, u32),
    /// Leaf index of a committed single-payout receipt.
    CommittedPayout(u64),
    /// What the anchor owes on receipts still `Settled`.
    Owed,
}

/// Running totals over every receipt with an unconfirmed naira leg.
#[contracttype]
#[derive(Clone, Default)]
struct Owed {
    usdc: i128,
    kobo: i128,
    open: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RunSettled {
    #[topic]
    pub run_id: u64,
    pub chunk: u32,
    pub legs: u32,
    pub usdc_paid: i128,
    pub naira_leg_usdc: i128,
    pub fee_usdc: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DestinationSet {
    #[topic]
    pub payee_id: u32,
    pub naira_bps: u32,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PayoutRecorded {
    #[topic]
    pub payout_id: u64,
    pub ngn_out: i128,
    pub gap_bps: i32,
}

/// A paid receipt entered the private-receipt tree. The event does not name the receipt.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptCommitted {
    #[topic]
    pub index: u32,
    pub leaf: U256,
    pub root: U256,
}

#[contract]
pub struct PaylineRegistry;

fn config(env: &Env) -> Config {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .expect("constructor sets the config")
}

fn bump(env: &Env, key: &DataKey) {
    let max = env.storage().max_ttl();
    env.storage().persistent().extend_ttl(key, max / 2, max);
}

/// About 30 days of 5-second ledgers. The instance TTL also keeps the
/// contract's code alive, and rent scales with code size, so extending a
/// 50 KB contract to the network maximum costs more than one transaction may
/// pay. Every call that touches the instance renews it once it falls below
/// half, so an active registry never lapses; an idle one can be restored.
const INSTANCE_TTL: u32 = 518_400;

fn bump_instance(env: &Env) {
    let extend_to = INSTANCE_TTL.min(env.storage().max_ttl());
    env.storage()
        .instance()
        .extend_ttl(extend_to / 2, extend_to);
}

fn load_payee(env: &Env, payee_id: u32) -> Result<Payee, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Payee(payee_id))
        .ok_or(Error::PayeeNotFound)
}

fn save_payee(env: &Env, payee: &Payee) {
    let key = DataKey::Payee(payee.id);
    env.storage().persistent().set(&key, payee);
    bump(env, &key);
}

fn load_destination(env: &Env, payee_id: u32) -> Result<Destination, Error> {
    env.storage()
        .persistent()
        .get(&DataKey::Destination(payee_id))
        .ok_or(Error::PayeeNotAccepted)
}

fn save_destination(env: &Env, payee_id: u32, destination: &Destination) {
    let key = DataKey::Destination(payee_id);
    env.storage().persistent().set(&key, destination);
    bump(env, &key);
    DestinationSet {
        payee_id,
        naira_bps: destination.naira_bps,
    }
    .publish(env);
}

fn receipt_key(source: &ReceiptSource) -> DataKey {
    match source {
        ReceiptSource::Payroll(run_id, payee_id) => DataKey::PayrollReceipt(*run_id, *payee_id),
        ReceiptSource::Payout(payout_id) => DataKey::PayoutReceipt(*payout_id),
    }
}

fn committed_key(source: &ReceiptSource) -> DataKey {
    match source {
        ReceiptSource::Payroll(run_id, payee_id) => DataKey::CommittedPayroll(*run_id, *payee_id),
        ReceiptSource::Payout(payout_id) => DataKey::CommittedPayout(*payout_id),
    }
}

fn tree_size(env: &Env) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::TreeSize)
        .unwrap_or(0)
}

/// The node at (level, index), or the empty subtree's hash where nothing was written.
fn tree_node(env: &Env, level: u32, index: u32) -> U256 {
    env.storage()
        .persistent()
        .get(&DataKey::TreeNode(level, index))
        .unwrap_or_else(|| poseidon::u256(env, &zk::ZEROS[level as usize]))
}

fn set_node(env: &Env, level: u32, index: u32, value: &U256) {
    let key = DataKey::TreeNode(level, index);
    env.storage().persistent().set(&key, value);
    bump(env, &key);
}

fn tree_root(env: &Env) -> U256 {
    tree_node(env, zk::TREE_DEPTH, 0)
}

/// Appends a leaf and returns (index, new root).
fn tree_insert(env: &Env, p: &poseidon::Poseidon, leaf: &U256) -> Result<(u32, U256), Error> {
    let index = tree_size(env);
    if index >= 1u32 << zk::TREE_DEPTH {
        return Err(Error::TreeFull);
    }
    set_node(env, 0, index, leaf);
    let mut current = leaf.clone();
    let mut i = index;
    for level in 0..zk::TREE_DEPTH {
        let sibling = tree_node(env, level, i ^ 1);
        current = if i & 1 == 0 {
            p.hash2(&current, &sibling)
        } else {
            p.hash2(&sibling, &current)
        };
        i >>= 1;
        set_node(env, level + 1, i, &current);
    }
    env.storage()
        .persistent()
        .set(&DataKey::TreeSize, &(index + 1));
    bump(env, &DataKey::TreeSize);
    let root_key = DataKey::KnownRoot(current.clone());
    env.storage().persistent().set(&root_key, &(index + 1));
    bump(env, &root_key);
    Ok((index, current))
}

fn check_destination(destination: &Destination) -> Result<(), Error> {
    math::check_bps(destination.naira_bps).map(|_| ())
}

fn add(a: i128, b: i128) -> Result<i128, Error> {
    a.checked_add(b).ok_or(Error::Overflow)
}

fn owed(env: &Env) -> Owed {
    env.storage()
        .persistent()
        .get(&DataKey::Owed)
        .unwrap_or_default()
}

fn save_owed(env: &Env, owed: &Owed) {
    env.storage().persistent().set(&DataKey::Owed, owed);
    bump(env, &DataKey::Owed);
}

/// A receipt with a naira leg was written: the anchor now owes its naira.
fn owe(env: &Env, usdc: i128, kobo: i128, receipts: u32) -> Result<(), Error> {
    let mut o = owed(env);
    o.usdc = add(o.usdc, usdc)?;
    o.kobo = add(o.kobo, kobo)?;
    o.open = o.open.checked_add(receipts).ok_or(Error::Overflow)?;
    save_owed(env, &o);
    Ok(())
}

/// A `Settled` receipt became final (paid or refunded): it is owed no longer.
fn settle_owed(env: &Env, receipt: &Receipt) -> Result<(), Error> {
    let mut o = owed(env);
    o.usdc = o
        .usdc
        .checked_sub(receipt.naira_leg_usdc)
        .ok_or(Error::Overflow)?;
    o.kobo = o.kobo.checked_sub(receipt.ngn_out).ok_or(Error::Overflow)?;
    o.open = o.open.checked_sub(1).ok_or(Error::Overflow)?;
    save_owed(env, &o);
    Ok(())
}

#[contractimpl]
impl PaylineRegistry {
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        admin: Address,
        treasury: Address,
        token: Address,
        anchor: Address,
        settler: Address,
        fee_to: Address,
        fee_bps: u32,
        rate_guard: RateGuard,
    ) -> Result<(), Error> {
        math::check_bps(fee_bps)?;
        oracle::check_guard(&rate_guard)?;
        let config = Config {
            admin,
            treasury,
            token,
            anchor,
            settler,
            fee_to,
            fee_bps,
            rate_guard,
        };
        env.storage().instance().set(&DataKey::Config, &config);
        env.storage().instance().set(&DataKey::NextPayeeId, &1u32);
        bump_instance(&env);
        Ok(())
    }

    // ---------------------------------------------------------------- payees

    /// Admin invites a payee. The payee is inactive until its owner accepts
    /// with a destination, so nobody is added against their will.
    pub fn invite_payee(
        env: Env,
        owner: Address,
        kind: PayeeKind,
        agent: Option<Address>,
    ) -> Result<u32, Error> {
        config(&env).admin.require_auth();
        match (kind, &agent) {
            (PayeeKind::Agent, Some(agent)) if *agent != owner => {}
            (PayeeKind::Human, None) => {}
            _ => return Err(Error::InvalidPayee),
        }
        let id: u32 = env
            .storage()
            .instance()
            .get(&DataKey::NextPayeeId)
            .unwrap_or(1);
        env.storage().instance().set(
            &DataKey::NextPayeeId,
            &id.checked_add(1).ok_or(Error::Overflow)?,
        );
        bump_instance(&env);
        save_payee(
            &env,
            &Payee {
                id,
                owner,
                kind,
                agent,
                accepted: false,
                active: false,
            },
        );
        Ok(id)
    }

    /// The owner accepts an invite by choosing a destination.
    pub fn accept_invite(env: Env, payee_id: u32, destination: Destination) -> Result<(), Error> {
        let mut payee = load_payee(&env, payee_id)?;
        payee.owner.require_auth();
        if payee.accepted {
            return Err(Error::AlreadyAccepted);
        }
        check_destination(&destination)?;
        save_destination(&env, payee_id, &destination);
        payee.accepted = true;
        payee.active = true;
        save_payee(&env, &payee);
        Ok(())
    }

    /// Changes where a payee's money goes. Only the owner can call this.
    pub fn set_destination(env: Env, payee_id: u32, destination: Destination) -> Result<(), Error> {
        let payee = load_payee(&env, payee_id)?;
        payee.owner.require_auth();
        if !payee.accepted {
            return Err(Error::PayeeNotAccepted);
        }
        if !payee.active {
            return Err(Error::PayeeInactive);
        }
        check_destination(&destination)?;
        save_destination(&env, payee_id, &destination);
        Ok(())
    }

    /// Admin stops future pay to a payee. It cannot redirect anything.
    pub fn remove_payee(env: Env, payee_id: u32) -> Result<(), Error> {
        config(&env).admin.require_auth();
        let mut payee = load_payee(&env, payee_id)?;
        payee.active = false;
        save_payee(&env, &payee);
        Ok(())
    }

    // --------------------------------------------------------------- payroll

    /// Pays one chunk (up to `MAX_LEGS` payees) of a payroll run from the
    /// treasury and writes a receipt per payee, all in this call.
    ///
    /// USDC shares go to each payee's wallet; naira shares are summed into
    /// one transfer to the anchor, which pays the banks; the fee goes to
    /// `fee_to`. Returns the total USDC that left the treasury.
    pub fn run_payroll(
        env: Env,
        run_id: u64,
        chunk: u32,
        legs: Vec<PayrollLeg>,
        reference_rate: i128,
        reference_date: u32,
    ) -> Result<i128, Error> {
        let cfg = config(&env);
        cfg.treasury.require_auth();

        let count = legs.len();
        if count == 0 {
            return Err(Error::EmptyRun);
        }
        if count > MAX_LEGS {
            return Err(Error::TooManyLegs);
        }
        math::check_rate(reference_rate)?;
        let run_key = DataKey::Run(run_id, chunk);
        if env.storage().persistent().has(&run_key) {
            return Err(Error::RunExists);
        }

        let usdc = token::Client::new(&env, &cfg.token);
        // USDC legs are paid after every leg is checked and the treasury's
        // balance covers the whole call, so a short treasury gets a clear error.
        // (A failed transfer would also undo the whole call: a Soroban
        // transaction never leaves some legs paid and others not.)
        let mut wallet_legs: Vec<(Address, i128)> = Vec::new(&env);
        let mut usdc_paid: i128 = 0;
        let mut naira_total: i128 = 0;
        let mut kobo_total: i128 = 0;
        let mut naira_legs: u32 = 0;
        let mut fee_total: i128 = 0;
        // Read once, on the first naira leg; a run without naira legs needs no oracle.
        let mut oracle_rate: Option<i128> = None;

        for leg in legs.iter() {
            let payee = load_payee(&env, leg.payee_id)?;
            if !payee.active {
                return Err(Error::PayeeInactive);
            }
            let destination = load_destination(&env, leg.payee_id)?;
            if destination.naira_bps != leg.expected_naira_bps
                || destination.bank_ref != leg.expected_bank_ref
            {
                return Err(Error::DestinationChanged);
            }

            let source = ReceiptSource::Payroll(run_id, leg.payee_id);
            let key = receipt_key(&source);
            if env.storage().persistent().has(&key) {
                return Err(Error::DuplicatePayee);
            }

            math::check_usdc(leg.gross_usdc)?;
            math::check_kobo(leg.ngn_out)?;
            let (naira_leg, usdc_leg) = math::split(leg.gross_usdc, destination.naira_bps)?;
            let (executed_rate, gap_bps) = if naira_leg > 0 {
                if leg.ngn_out <= 0 || leg.quote_id.is_empty() {
                    return Err(Error::MissingQuote);
                }
                let rate = math::executed_rate(naira_leg, leg.ngn_out)?;
                let oracle = match oracle_rate {
                    Some(o) => o,
                    None => {
                        let o = oracle::rate(&env, &cfg.rate_guard)?.rate;
                        oracle::check_reference(&cfg.rate_guard, o, reference_rate)?;
                        oracle_rate = Some(o);
                        o
                    }
                };
                oracle::check_executed(&cfg.rate_guard, oracle, rate)?;
                naira_legs += 1;
                kobo_total = add(kobo_total, leg.ngn_out)?;
                (rate, math::gap_bps(reference_rate, rate)?)
            } else {
                if leg.ngn_out != 0 {
                    return Err(Error::InvalidAmount);
                }
                (0, 0)
            };
            let fee = math::fee(leg.gross_usdc, cfg.fee_bps)?;

            if usdc_leg > 0 {
                wallet_legs.push_back((destination.usdc_wallet.clone(), usdc_leg));
            }
            usdc_paid = add(usdc_paid, usdc_leg)?;
            naira_total = add(naira_total, naira_leg)?;
            fee_total = add(fee_total, fee)?;

            env.storage().persistent().set(
                &key,
                &Receipt {
                    source,
                    usdc_wallet: Some(destination.usdc_wallet.clone()),
                    bank_ref: if naira_leg > 0 {
                        Some(destination.bank_ref.clone())
                    } else {
                        None
                    },
                    gross_usdc: leg.gross_usdc,
                    usdc_leg,
                    naira_leg_usdc: naira_leg,
                    ngn_out: leg.ngn_out,
                    executed_rate,
                    reference_rate,
                    reference_date,
                    gap_bps,
                    oracle_rate: if naira_leg > 0 {
                        oracle_rate.unwrap_or(0)
                    } else {
                        0
                    },
                    fee_usdc: fee,
                    quote_id: leg.quote_id.clone(),
                    status: if naira_leg > 0 {
                        ReceiptStatus::Settled
                    } else {
                        ReceiptStatus::Paid
                    },
                    bank_reference: None,
                    refund_tx: None,
                    ledger: env.ledger().sequence(),
                },
            );
            bump(&env, &key);
        }

        let total = add(add(usdc_paid, naira_total)?, fee_total)?;
        if usdc.balance(&cfg.treasury) < total {
            return Err(Error::InsufficientBalance);
        }
        for (wallet, amount) in wallet_legs.iter() {
            usdc.transfer(&cfg.treasury, &wallet, &amount);
        }
        if naira_total > 0 {
            usdc.transfer(&cfg.treasury, &cfg.anchor, &naira_total);
            owe(&env, naira_total, kobo_total, naira_legs)?;
        }
        if fee_total > 0 {
            usdc.transfer(&cfg.treasury, &cfg.fee_to, &fee_total);
        }

        env.storage().persistent().set(&run_key, &count);
        bump(&env, &run_key);
        RunSettled {
            run_id,
            chunk,
            legs: count,
            usdc_paid,
            naira_leg_usdc: naira_total,
            fee_usdc: fee_total,
        }
        .publish(&env);

        add(add(usdc_paid, naira_total)?, fee_total)
    }

    // ---------------------------------------------------------- single payouts

    /// Writes the receipt for a single payout once its USDC has settled.
    pub fn record_payout(env: Env, record: PayoutRecord) -> Result<(), Error> {
        let cfg = config(&env);
        cfg.settler.require_auth();
        if record.usdc_paid <= 0 || record.ngn_out <= 0 || record.fee_usdc < 0 {
            return Err(Error::InvalidAmount);
        }
        math::check_usdc(record.usdc_paid)?;
        math::check_kobo(record.ngn_out)?;
        if record.fee_usdc > math::MAX_USDC {
            return Err(Error::InvalidAmount);
        }
        math::check_rate(record.reference_rate)?;
        if record.quote_id.is_empty() {
            return Err(Error::MissingQuote);
        }
        let source = ReceiptSource::Payout(record.payout_id);
        let key = receipt_key(&source);
        if env.storage().persistent().has(&key) {
            return Err(Error::PayoutExists);
        }
        let executed_rate = math::executed_rate(record.usdc_paid, record.ngn_out)?;
        let gap_bps = math::gap_bps(record.reference_rate, executed_rate)?;
        let oracle_rate = oracle::rate(&env, &cfg.rate_guard)?.rate;
        oracle::check_reference(&cfg.rate_guard, oracle_rate, record.reference_rate)?;
        oracle::check_executed(&cfg.rate_guard, oracle_rate, executed_rate)?;
        owe(&env, record.usdc_paid, record.ngn_out, 1)?;
        env.storage().persistent().set(
            &key,
            &Receipt {
                source,
                usdc_wallet: None,
                bank_ref: Some(record.bank_ref),
                gross_usdc: record.usdc_paid,
                usdc_leg: 0,
                naira_leg_usdc: record.usdc_paid,
                ngn_out: record.ngn_out,
                executed_rate,
                reference_rate: record.reference_rate,
                reference_date: record.reference_date,
                gap_bps,
                oracle_rate,
                fee_usdc: record.fee_usdc,
                quote_id: record.quote_id,
                status: ReceiptStatus::Settled,
                bank_reference: None,
                refund_tx: None,
                ledger: env.ledger().sequence(),
            },
        );
        bump(&env, &key);
        PayoutRecorded {
            payout_id: record.payout_id,
            ngn_out: record.ngn_out,
            gap_bps,
        }
        .publish(&env);
        Ok(())
    }

    // ------------------------------------------------------------ bank outcome

    /// Adds the bank's transfer reference. Only once, only from `Settled`.
    pub fn mark_bank_paid(
        env: Env,
        source: ReceiptSource,
        bank_reference: String,
    ) -> Result<(), Error> {
        config(&env).settler.require_auth();
        if bank_reference.is_empty() {
            return Err(Error::InvalidAmount);
        }
        let key = receipt_key(&source);
        let mut receipt: Receipt = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::ReceiptNotFound)?;
        if receipt.status != ReceiptStatus::Settled {
            return Err(Error::ReceiptFinal);
        }
        settle_owed(&env, &receipt)?;
        receipt.status = ReceiptStatus::Paid;
        receipt.bank_reference = Some(bank_reference);
        env.storage().persistent().set(&key, &receipt);
        bump(&env, &key);
        Ok(())
    }

    /// Records that a failed bank transfer was refunded. Only once, only from `Settled`.
    pub fn mark_refunded(
        env: Env,
        source: ReceiptSource,
        refund_tx: BytesN<32>,
    ) -> Result<(), Error> {
        config(&env).settler.require_auth();
        let key = receipt_key(&source);
        let mut receipt: Receipt = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::ReceiptNotFound)?;
        if receipt.status != ReceiptStatus::Settled {
            return Err(Error::ReceiptFinal);
        }
        settle_owed(&env, &receipt)?;
        receipt.status = ReceiptStatus::Refunded;
        receipt.refund_tx = Some(refund_tx);
        env.storage().persistent().set(&key, &receipt);
        bump(&env, &key);
        Ok(())
    }

    // ------------------------------------------------------- private receipts

    /// Adds a paid receipt to the private-receipt tree, so its payee can later
    /// prove facts about it without naming it. `holder` is Poseidon(secret,
    /// HOLDER_DOMAIN) for a secret only the payee keeps.
    ///
    /// The leaf is computed here from the stored receipt, never from the
    /// caller's values. Payroll receipts are committed by the payee's owner,
    /// single payouts by the settler. Once per receipt, only when `Paid`
    /// (a paid receipt never changes again). Returns the leaf index.
    pub fn commit_receipt(env: Env, source: ReceiptSource, holder: U256) -> Result<u32, Error> {
        let receipt: Receipt = env
            .storage()
            .persistent()
            .get(&receipt_key(&source))
            .ok_or(Error::ReceiptNotFound)?;
        match &source {
            ReceiptSource::Payroll(_, payee_id) => {
                load_payee(&env, *payee_id)?.owner.require_auth()
            }
            ReceiptSource::Payout(_) => config(&env).settler.require_auth(),
        }
        if receipt.status != ReceiptStatus::Paid {
            return Err(Error::ReceiptNotPaid);
        }
        let committed = committed_key(&source);
        if env.storage().persistent().has(&committed) {
            return Err(Error::AlreadyCommitted);
        }
        zk::check_field(&env, &holder, true)?;

        let p = poseidon::Poseidon::new(&env);
        let leaf = zk::receipt_leaf(&env, &p, &receipt, &holder)?;
        let (index, root) = tree_insert(&env, &p, &leaf)?;
        env.storage().persistent().set(&committed, &index);
        bump(&env, &committed);
        ReceiptCommitted { index, leaf, root }.publish(&env);
        Ok(index)
    }

    /// True when `proof` shows that a paid receipt in this contract's tree
    /// (under `claim.root`) matches every bound in `claim` and that the prover
    /// holds its secret. False for a wrong proof, a root this contract never
    /// had, or a bound outside the circuit's range. Malformed curve points
    /// abort the call. Reads only; any account can call it.
    pub fn verify_receipt_proof(env: Env, proof: ReceiptProof, claim: ReceiptClaim) -> bool {
        if !env
            .storage()
            .persistent()
            .has(&DataKey::KnownRoot(claim.root.clone()))
        {
            return false;
        }
        zk::verify(&env, &proof, &claim).unwrap_or(false)
    }

    /// The tree's current root and number of leaves.
    pub fn receipt_tree(env: Env) -> (U256, u32) {
        (tree_root(&env), tree_size(&env))
    }

    /// Leaf index of a committed receipt, or none.
    pub fn receipt_commitment(env: Env, source: ReceiptSource) -> Option<u32> {
        env.storage().persistent().get(&committed_key(&source))
    }

    /// Whether this contract's tree ever had `root`.
    pub fn is_known_root(env: Env, root: U256) -> bool {
        env.storage().persistent().has(&DataKey::KnownRoot(root))
    }

    /// The leaf at `index`, its sibling at every level (bottom first) and the
    /// current root: what a prover needs, read in one call.
    pub fn receipt_path(env: Env, index: u32) -> Result<(U256, Vec<U256>, U256), Error> {
        if index >= tree_size(&env) {
            return Err(Error::ReceiptNotFound);
        }
        let mut siblings = Vec::new(&env);
        let mut i = index;
        for level in 0..zk::TREE_DEPTH {
            siblings.push_back(tree_node(&env, level, i ^ 1));
            i >>= 1;
        }
        Ok((tree_node(&env, 0, index), siblings, tree_root(&env)))
    }

    // ----------------------------------------------------------------- reads

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    /// The oracle rate (naira per USDC, 7 decimals) the next receipt would be
    /// checked against, or why there is none.
    pub fn oracle_rate(env: Env) -> Result<OracleRate, Error> {
        oracle::rate(&env, &config(&env).rate_guard)
    }

    /// Proof of reserves: the anchor's USDC against what it owes on naira legs
    /// the bank has not confirmed. Every number is read from the chain.
    pub fn reserves(env: Env) -> Reserves {
        let cfg = config(&env);
        let o = owed(&env);
        let held_usdc = token::Client::new(&env, &cfg.token).balance(&cfg.anchor);
        Reserves {
            anchor: cfg.anchor,
            held_usdc,
            owed_usdc: o.usdc,
            owed_kobo: o.kobo,
            open_receipts: o.open,
            covered: held_usdc >= o.usdc,
        }
    }

    pub fn payee(env: Env, payee_id: u32) -> Result<Payee, Error> {
        load_payee(&env, payee_id)
    }

    pub fn destination(env: Env, payee_id: u32) -> Result<Destination, Error> {
        load_destination(&env, payee_id)
    }

    pub fn receipt(env: Env, source: ReceiptSource) -> Result<Receipt, Error> {
        env.storage()
            .persistent()
            .get(&receipt_key(&source))
            .ok_or(Error::ReceiptNotFound)
    }

    /// Number of legs settled in a run chunk, or none if it has not run.
    pub fn run(env: Env, run_id: u64, chunk: u32) -> Option<u32> {
        env.storage().persistent().get(&DataKey::Run(run_id, chunk))
    }
}

#[cfg(test)]
mod test;
#[cfg(test)]
mod test_oracle;
#[cfg(test)]
mod test_zk;
#[cfg(test)]
mod zk_fixture;
