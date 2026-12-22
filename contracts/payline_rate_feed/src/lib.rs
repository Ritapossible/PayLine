//! Payline rate feed: a SEP-40 price feed with one fixed publisher.
//!
//! No public Stellar oracle carries a naira price on testnet, so Payline
//! publishes one here, from a market source that is not the CBN (see
//! `docs/ORACLE.md`). The registry reads it next to Reflector's USDC price.
//!
//! - Prices follow SEP-40: the price of `asset` in units of `base`, scaled by
//!   `10^decimals`. For NGN against USD that is US dollars per naira.
//! - Only the publisher set in the constructor can publish. There is no admin,
//!   no upgrade and no way to change the publisher: a new key needs a new feed.
//! - Timestamps are Unix seconds, never in the future and strictly increasing
//!   per asset, so an old price can never be replayed over a newer one.
//! - The last `HISTORY` prices of each asset are kept for `price` and `prices`.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol, Vec,
};

/// Prices kept per asset.
pub const HISTORY: u32 = 48;

/// SEP-40 asset: a Stellar asset contract, or any other asset by its code.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 price record.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeedConfig {
    pub publisher: Address,
    pub base: Asset,
    pub assets: Vec<Asset>,
    pub decimals: u32,
    /// Expected seconds between prices (informational, as in SEP-40).
    pub resolution: u32,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum FeedError {
    UnknownAsset = 1,
    InvalidPrice = 2,
    /// The timestamp is in the future, or not after the last price of this asset.
    InvalidTimestamp = 3,
    InvalidConfig = 4,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Config,
    /// Number of prices ever published for an asset.
    Count(Asset),
    /// Price at `count % HISTORY`.
    Slot(Asset, u32),
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PricePublished {
    #[topic]
    pub asset: Asset,
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct RateFeed;

fn config(env: &Env) -> FeedConfig {
    env.storage()
        .instance()
        .get(&DataKey::Config)
        .expect("constructor sets the config")
}

/// About 7 days of 5-second ledgers. Rent is charged for every ledger an
/// entry is kept alive, so renewing to the network maximum (about 180 days)
/// costs far more and on 22 Dec 2026 cost more than one transaction may carry.
/// A lapsed persistent entry is archived, not deleted, and can be restored.
const ENTRY_TTL: u32 = 120_960;

fn bump_instance(env: &Env) {
    let extend_to = ENTRY_TTL.min(env.storage().max_ttl());
    env.storage()
        .instance()
        .extend_ttl(extend_to / 2, extend_to);
}

fn count(env: &Env, asset: &Asset) -> u32 {
    env.storage()
        .persistent()
        .get(&DataKey::Count(asset.clone()))
        .unwrap_or(0)
}

/// The `back`-th most recent price (0 = latest), if it is still kept.
fn nth_latest(env: &Env, asset: &Asset, back: u32) -> Option<PriceData> {
    let n = count(env, asset);
    if back >= n || back >= HISTORY {
        return None;
    }
    let slot = (n - 1 - back) % HISTORY;
    env.storage()
        .persistent()
        .get(&DataKey::Slot(asset.clone(), slot))
}

#[contractimpl]
impl RateFeed {
    pub fn __constructor(
        env: Env,
        publisher: Address,
        base: Asset,
        assets: Vec<Asset>,
        decimals: u32,
        resolution: u32,
    ) -> Result<(), FeedError> {
        if assets.is_empty() || decimals > 18 || resolution == 0 || assets.contains(&base) {
            return Err(FeedError::InvalidConfig);
        }
        env.storage().instance().set(
            &DataKey::Config,
            &FeedConfig {
                publisher,
                base,
                assets,
                decimals,
                resolution,
            },
        );
        bump_instance(&env);
        Ok(())
    }

    /// Publishes the price of `asset` at `timestamp` (Unix seconds). Publisher only.
    pub fn set_price(env: Env, asset: Asset, price: i128, timestamp: u64) -> Result<(), FeedError> {
        let cfg = config(&env);
        cfg.publisher.require_auth();
        if !cfg.assets.contains(&asset) {
            return Err(FeedError::UnknownAsset);
        }
        if price <= 0 {
            return Err(FeedError::InvalidPrice);
        }
        if timestamp > env.ledger().timestamp() {
            return Err(FeedError::InvalidTimestamp);
        }
        if let Some(last) = nth_latest(&env, &asset, 0) {
            if timestamp <= last.timestamp {
                return Err(FeedError::InvalidTimestamp);
            }
        }
        let n = count(&env, &asset);
        let extend_to = ENTRY_TTL.min(env.storage().max_ttl());
        let slot_key = DataKey::Slot(asset.clone(), n % HISTORY);
        env.storage()
            .persistent()
            .set(&slot_key, &PriceData { price, timestamp });
        env.storage()
            .persistent()
            .extend_ttl(&slot_key, extend_to / 2, extend_to);
        let count_key = DataKey::Count(asset.clone());
        env.storage().persistent().set(&count_key, &(n + 1));
        env.storage()
            .persistent()
            .extend_ttl(&count_key, extend_to / 2, extend_to);
        bump_instance(&env);
        PricePublished {
            asset,
            price,
            timestamp,
        }
        .publish(&env);
        Ok(())
    }

    // ------------------------------------------------------------ SEP-40 reads

    pub fn base(env: Env) -> Asset {
        config(&env).base
    }

    pub fn assets(env: Env) -> Vec<Asset> {
        config(&env).assets
    }

    pub fn decimals(env: Env) -> u32 {
        config(&env).decimals
    }

    pub fn resolution(env: Env) -> u32 {
        config(&env).resolution
    }

    /// The most recent price of `asset`, or none.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        nth_latest(&env, &asset, 0)
    }

    /// The kept price published with exactly `timestamp`, or none.
    pub fn price(env: Env, asset: Asset, timestamp: u64) -> Option<PriceData> {
        (0..HISTORY)
            .map_while(|back| nth_latest(&env, &asset, back))
            .find(|p| p.timestamp == timestamp)
    }

    /// Up to `records` most recent prices, newest first, or none if there are none.
    pub fn prices(env: Env, asset: Asset, records: u32) -> Option<Vec<PriceData>> {
        let mut out = Vec::new(&env);
        for back in 0..records.min(HISTORY) {
            match nth_latest(&env, &asset, back) {
                Some(p) => out.push_back(p),
                None => break,
            }
        }
        if out.is_empty() {
            None
        } else {
            Some(out)
        }
    }

    /// Timestamp of the newest price of any asset (0 if none).
    pub fn last_timestamp(env: Env) -> u64 {
        let mut latest = 0;
        for asset in config(&env).assets.iter() {
            if let Some(p) = nth_latest(&env, &asset, 0) {
                latest = latest.max(p.timestamp);
            }
        }
        latest
    }

    pub fn config(env: Env) -> FeedConfig {
        config(&env)
    }
}

#[cfg(test)]
mod test;
