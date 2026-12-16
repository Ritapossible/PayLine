pragma circom 2.1.6;

// PayLine private receipt.
//
// Proves: there is a leaf under `root` (a root of payline_registry's
// private-receipt tree) whose receipt has
//   rate_min <= executed_rate <= rate_max
//   reference_date == reference_date
//   gap_bps <= max_gap_bps
//   fee_usdc <= max_fee_usdc
//   ngn_min <= ngn_out <= ngn_max
// and that the prover knows the secret behind the leaf's holder.
// Outputs receipt_tag = Poseidon(leaf, secret).
//
// The leaf is computed by the contract from the stored receipt, so a leaf
// under a contract root is a paid receipt the contract wrote. Its layout must
// match `receipt_leaf` in contracts/payline_registry/src/zk.rs.

include "../node_modules/circomlib/circuits/poseidon.circom";
include "../node_modules/circomlib/circuits/comparators.circom";
include "../node_modules/circomlib/circuits/bitify.circom";

// "payline-receipt-v1" and "payline-holder" as numbers.
function LEAF_VERSION() { return 0x7061796c696e652d726563656970742d7631; }
function HOLDER_DOMAIN() { return 0x7061796c696e652d686f6c646572; }

template H2() {
    signal input a;
    signal input b;
    signal output out;
    component p = Poseidon(2);
    p.inputs[0] <== a;
    p.inputs[1] <== b;
    out <== p.out;
}

// a <= b for values the caller range-checks to 64 bits.
template Le64() {
    signal input a;
    signal input b;
    signal output ok;
    component c = LessEqThan(64);
    c.in[0] <== a;
    c.in[1] <== b;
    ok <== c.out;
}

template Bits64() {
    signal input in;
    component n = Num2Bits(64);
    n.in <== in;
}

template PaylineReceipt(levels) {
    // ---- public
    signal input root;
    signal input rate_min;
    signal input rate_max;
    signal input reference_date;
    signal input max_gap;          // max_gap_bps + 2^31
    signal input max_fee_usdc;
    signal input ngn_min;
    signal input ngn_max;
    signal input context;          // chosen by the checker; binds the proof to their request
    signal output receipt_tag;

    // ---- private: the receipt as the contract hashed it
    signal input source;           // kind * 2^128 + id * 2^64 + payee_id
    signal input bank_hi;
    signal input bank_lo;
    signal input gross_usdc;
    signal input ngn_out;
    signal input executed_rate;
    signal input reference_rate;
    signal input gap;              // gap_bps + 2^31
    signal input fee_usdc;
    signal input ledger;
    // ---- private: the holder's secret and the Merkle path
    signal input secret;
    signal input path_elements[levels];
    signal input path_indices[levels];

    // holder = Poseidon(secret, "payline-holder")
    component holder = H2();
    holder.a <== secret;
    holder.b <== HOLDER_DOMAIN();

    // leaf = Poseidon chain over the receipt fields, in the contract's order.
    var n = 12;
    signal fields[n];
    fields[0] <== source;
    fields[1] <== bank_hi;
    fields[2] <== bank_lo;
    fields[3] <== gross_usdc;
    fields[4] <== ngn_out;
    fields[5] <== executed_rate;
    fields[6] <== reference_rate;
    fields[7] <== reference_date;
    fields[8] <== gap;
    fields[9] <== fee_usdc;
    fields[10] <== ledger;
    fields[11] <== holder.out;
    component chain[n];
    for (var i = 0; i < n; i++) {
        chain[i] = H2();
        chain[i].a <== i == 0 ? LEAF_VERSION() : chain[i - 1].out;
        chain[i].b <== fields[i];
    }
    signal leaf <== chain[n - 1].out;

    // Merkle path from leaf to root.
    component hashers[levels];
    signal cur[levels + 1];
    signal left[levels];
    signal right[levels];
    cur[0] <== leaf;
    for (var i = 0; i < levels; i++) {
        path_indices[i] * (1 - path_indices[i]) === 0;
        left[i] <== cur[i] + path_indices[i] * (path_elements[i] - cur[i]);
        right[i] <== path_elements[i] + path_indices[i] * (cur[i] - path_elements[i]);
        hashers[i] = H2();
        hashers[i].a <== left[i];
        hashers[i].b <== right[i];
        cur[i + 1] <== hashers[i].out;
    }
    root === cur[levels];

    // Range checks: every compared value fits in 64 bits, so the comparators are sound.
    component bits[10];
    var checked[10] = [rate_min, rate_max, max_gap, max_fee_usdc, ngn_min, ngn_max,
                       executed_rate, gap, fee_usdc, ngn_out];
    for (var i = 0; i < 10; i++) {
        bits[i] = Bits64();
        bits[i].in <== checked[i];
    }

    component le[6];
    for (var i = 0; i < 6; i++) { le[i] = Le64(); }
    le[0].a <== rate_min;      le[0].b <== executed_rate;
    le[1].a <== executed_rate; le[1].b <== rate_max;
    le[2].a <== gap;           le[2].b <== max_gap;
    le[3].a <== fee_usdc;      le[3].b <== max_fee_usdc;
    le[4].a <== ngn_min;       le[4].b <== ngn_out;
    le[5].a <== ngn_out;       le[5].b <== ngn_max;
    for (var i = 0; i < 6; i++) { le[i].ok === 1; }

    // reference_date is a public input that is also hashed into the leaf above,
    // so the leaf only matches when the receipt's date equals it.

    // context takes part in a constraint so it cannot be swapped under the same proof.
    signal context_sq <== context * context;

    // receipt_tag = Poseidon(leaf, secret)
    component tag = H2();
    tag.a <== leaf;
    tag.b <== secret;
    receipt_tag <== tag.out;
}

component main {public [root, rate_min, rate_max, reference_date, max_gap, max_fee_usdc, ngn_min, ngn_max, context]} = PaylineReceipt(16);
