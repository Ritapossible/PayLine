//! Rebuilds the exact text Reclaim's attestor signed for a Payline transfer.
//!
//! A Reclaim claim is `provider`, `parameters` and `context`, three strings
//! hashed together (keccak256 of `provider\nparameters\ncontext`) into the
//! claim identifier, which the attestor signs. This module never parses what
//! the caller sends: it writes the strings itself from the receipt and the few
//! values the bank answered, so a claim about any other request, amount,
//! reference or response pattern hashes to a different identifier and fails.
//!
//! The format was taken from a live zkFetch run against the Nomba sandbox
//! with `@reclaimprotocol/zk-fetch` 2.2.0 (see `docs/BANK_PROOF.md`); the
//! anchor's TypeScript builds the same strings and a test pins them together.

use soroban_sdk::{Bytes, Env, String};

use crate::registry::ReceiptSource;
use crate::{Error, TransferClaim};

/// The one response pattern the anchor asks the attestor to check, as it
/// appears inside the parameters JSON (quotes escaped): Nomba's code and
/// description, then the transfer's id, status and amount. The last part is
/// optional in the pattern, but the contract requires it: the attestor only
/// signs 2xx answers, and every accepted Nomba transfer carries it.
pub const RESPONSE_REGEX_JSON: &str = r#"\"code\":\"(?<code>[0-9]{2,3})\",\"description\":\"(?<description>[A-Z_]{1,40})\"(?:,\"status\":true,\"data\":[{]\"id\":\"(?<transfer_id>API-TRANSFER-[0-9A-Za-z-]{1,80})\",\"status\":\"(?<status>[A-Z_]{1,32})\",\"type\":\"transfer\",\"amount\":(?<amount>[0-9]{1,12}(?:[.][0-9]{1,2})?),)?"#;

/// The sender and narration are fixed so the request body is known in full.
/// The account number, account name and bank code are secret parameters: the
/// attestor checks the request carried them but they never appear in the claim.
const BODY_START: &str = r#"{"body":"{\"amount\":"#;
const BODY_AFTER_AMOUNT: &str = r#",\"accountNumber\":\"{{accountNumber}}\",\"accountName\":\"{{accountName}}\",\"bankCode\":\"{{bankCode}}\",\"merchantTxRef\":\""#;
const BODY_END: &str = r#"\",\"senderName\":\"Payline\",\"narration\":\"Payline payout\"}","headers":{"Accept":"application/json","Content-Type":"application/json","User-Agent":"reclaim/0.0.1"},"method":"POST","responseMatches":[{"type":"regex","value":""#;
const PARAMS_URL: &str = r#""}],"responseRedactions":[],"url":""#;
const PARAMS_END: &str = r#""}"#;

const CONTEXT_START: &str =
    r#"{"contextAddress":"0x0000000000000000000000000000000000000000","contextMessage":"payline:"#;

/// Longest string field a claim may carry.
const MAX_FIELD: usize = 128;

pub fn push(out: &mut Bytes, s: &str) {
    out.extend_from_slice(s.as_bytes());
}

fn push_string(out: &mut Bytes, s: &String) {
    let mut buf = [0u8; MAX_FIELD];
    let len = s.len() as usize;
    s.copy_into_slice(&mut buf[..len]);
    out.extend_from_slice(&buf[..len]);
}

pub fn push_u64(out: &mut Bytes, mut n: u64) {
    let mut digits = [0u8; 20];
    let mut i = digits.len();
    loop {
        i -= 1;
        digits[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend_from_slice(&digits[i..]);
}

pub fn push_hex(out: &mut Bytes, bytes: &[u8]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    push(out, "0x");
    for b in bytes {
        out.push_back(HEX[(b >> 4) as usize]);
        out.push_back(HEX[(b & 0x0f) as usize]);
    }
}

/// Naira as JavaScript's `JSON.stringify` writes `kobo / 100`: no trailing
/// zeros, no decimal point for whole naira (150000 -> "1500", 150050 -> "1500.5").
pub fn push_naira(out: &mut Bytes, kobo: i128) -> Result<(), Error> {
    if kobo <= 0 || kobo > u64::MAX as i128 {
        return Err(Error::AmountMismatch);
    }
    let kobo = kobo as u64;
    push_u64(out, kobo / 100);
    let frac = kobo % 100;
    if frac != 0 {
        out.push_back(b'.');
        out.push_back(b'0' + (frac / 10) as u8);
        if !frac.is_multiple_of(10) {
            out.push_back(b'0' + (frac % 10) as u8);
        }
    }
    Ok(())
}

/// The transfer reference Payline sends the bank for a receipt:
/// `pl-po-<payout>` for a payout, `pl-pr-<run>-<leg>` for a payroll leg.
pub fn reference(env: &Env, source: &ReceiptSource) -> Bytes {
    let mut out = Bytes::new(env);
    match source {
        ReceiptSource::Payout(id) => {
            push(&mut out, "pl-po-");
            push_u64(&mut out, *id);
        }
        ReceiptSource::Payroll(run, leg) => {
            push(&mut out, "pl-pr-");
            push_u64(&mut out, *run);
            out.push_back(b'-');
            push_u64(&mut out, *leg as u64);
        }
    }
    out
}

/// The claim's `parameters`: the request Payline made and the pattern checked.
pub fn parameters(
    env: &Env,
    endpoint: &String,
    reference: &Bytes,
    kobo: i128,
) -> Result<Bytes, Error> {
    let mut out = Bytes::new(env);
    push(&mut out, BODY_START);
    push_naira(&mut out, kobo)?;
    push(&mut out, BODY_AFTER_AMOUNT);
    out.append(reference);
    push(&mut out, BODY_END);
    push(&mut out, RESPONSE_REGEX_JSON);
    push(&mut out, PARAMS_URL);
    push_string(&mut out, endpoint);
    push(&mut out, PARAMS_END);
    Ok(out)
}

/// The claim's `context`: our reference, what the attestor extracted from the
/// bank's answer (keys in sorted order, as Reclaim canonicalises it), and the
/// attestor's hash of the request.
pub fn context(env: &Env, reference: &Bytes, claim: &TransferClaim) -> Bytes {
    let a = &claim.accepted;
    let mut out = Bytes::new(env);
    push(&mut out, CONTEXT_START);
    out.append(reference);
    push(&mut out, r#"","extractedParameters":{"amount":""#);
    push_string(&mut out, &a.amount);
    push(&mut out, r#"","code":""#);
    push_string(&mut out, &claim.code);
    push(&mut out, r#"","description":""#);
    push_string(&mut out, &claim.description);
    push(&mut out, r#"","status":""#);
    push_string(&mut out, &a.status);
    push(&mut out, r#"","transfer_id":""#);
    push_string(&mut out, &a.transfer_id);
    push(&mut out, r#""},"providerHash":""#);
    push_hex(&mut out, &claim.provider_hash.to_array());
    push(&mut out, r#""}"#);
    out
}

/// The claim identifier: keccak256 of `http\n<parameters>\n<context>`.
pub fn identifier(env: &Env, parameters: &Bytes, context: &Bytes) -> [u8; 32] {
    let mut text = Bytes::new(env);
    push(&mut text, "http\n");
    text.append(parameters);
    text.push_back(b'\n');
    text.append(context);
    env.crypto().keccak256(&text).to_array()
}

/// What the attestor signs, as an Ethereum signed message (EIP-191):
/// `<identifier>\n<owner>\n<timestampS>\n<epoch>`, lowercase hex.
pub fn signed_digest(
    env: &Env,
    identifier: &[u8; 32],
    claim: &TransferClaim,
) -> soroban_sdk::crypto::Hash<32> {
    let mut data = Bytes::new(env);
    push_hex(&mut data, identifier);
    data.push_back(b'\n');
    push_hex(&mut data, &claim.owner.to_array());
    data.push_back(b'\n');
    push_u64(&mut data, claim.timestamp_s);
    data.push_back(b'\n');
    push_u64(&mut data, claim.epoch as u64);

    let mut message = Bytes::new(env);
    push(&mut message, "\x19Ethereum Signed Message:\n");
    push_u64(&mut message, data.len() as u64);
    message.append(&data);
    env.crypto().keccak256(&message)
}

/// Checks a string field is 1..=max bytes from `allowed`, so nothing in it
/// could need JSON escaping or reach outside its own quotes.
pub fn check_field(s: &String, max: usize, allowed: fn(u8) -> bool) -> Result<(), Error> {
    let len = s.len() as usize;
    if len == 0 || len > max || len > MAX_FIELD {
        return Err(Error::InvalidClaim);
    }
    let mut buf = [0u8; MAX_FIELD];
    s.copy_into_slice(&mut buf[..len]);
    if buf[..len].iter().all(|b| allowed(*b)) {
        Ok(())
    } else {
        Err(Error::InvalidClaim)
    }
}

/// Parses the bank's naira amount ("1500", "1500.5", "1500.05") into kobo.
pub fn parse_naira(s: &String) -> Result<i128, Error> {
    let len = s.len() as usize;
    if len == 0 || len > 16 {
        return Err(Error::InvalidClaim);
    }
    let mut buf = [0u8; 16];
    s.copy_into_slice(&mut buf[..len]);
    let text = &buf[..len];
    let (whole, frac) = match text.iter().position(|b| *b == b'.') {
        Some(dot) => (&text[..dot], &text[dot + 1..]),
        None => (text, &text[len..]),
    };
    if whole.is_empty()
        || whole.len() > 12
        || frac.len() > 2
        || (text.contains(&b'.') && frac.is_empty())
    {
        return Err(Error::InvalidClaim);
    }
    let mut kobo: i128 = 0;
    for b in whole {
        if !b.is_ascii_digit() {
            return Err(Error::InvalidClaim);
        }
        kobo = kobo * 10 + (b - b'0') as i128;
    }
    kobo *= 100;
    for (i, b) in frac.iter().enumerate() {
        if !b.is_ascii_digit() {
            return Err(Error::InvalidClaim);
        }
        kobo += (b - b'0') as i128 * if i == 0 { 10 } else { 1 };
    }
    Ok(kobo)
}
