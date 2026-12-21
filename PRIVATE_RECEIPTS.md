# Private receipts

A payee can prove "I was paid between X and Y naira at a rate between A and B on
CBN date D, with a gap of at most N bps and a fee of at most F" from a receipt the
`payline_registry` contract wrote, without saying who they are, which payout it
was, or which bank account was paid. Anyone checks the proof by calling the
contract's `verify_receipt_proof`. Public receipts stay exactly as they are: this
is additive, opt-in, and testnet only like the rest of Payline.

## How it fits together

```
 paid receipt (public, unchanged)
        │  commit_receipt(source, holder)        settler for a payout, payee owner for a payroll leg
        ▼
 Poseidon leaf ──► private-receipt tree (depth 16, 65,536 leaves, every root kept)
                                        │
 payee: secret + receipt + Merkle path ─┼─► Groth16 proof (circuits/payline_receipt.circom)
                                        ▼
 anyone: verify_receipt_proof(proof, claim) ─► true / false (BN254 pairing on-chain)
```

1. **Commit.** `commit_receipt(source, holder)` adds a **paid** receipt to an
   on-chain Poseidon Merkle tree. The contract computes the leaf itself from the
   receipt it stored, so nobody can commit values the contract did not write.
   `holder = Poseidon(secret, "payline-holder")`, so only whoever knows `secret`
   can prove about the leaf. A receipt is committed at most once. The call never
   changes the receipt.
2. **Prove.** Off-chain, the holder proves knowledge of a leaf in a tree root the
   contract produced whose fields satisfy the claim.
3. **Verify.** `verify_receipt_proof(proof, claim)` checks the root is one the
   contract produced, then runs the Groth16 check with the BN254 host functions
   (`g1_msm` for the public-input sum, one `pairing_check`). It is a read-only
   call: no signature, no fee if you simulate it.

## What is public and what is private

| | Public (in the claim) | Private (only in the proof's witness) |
|---|---|---|
| Which receipt | a tree root (shared by every receipt committed by then) and `receipt_tag` | payout id, run id, payee id, leaf index, Merkle path |
| Who | nothing | payee, payee's owner address, the secret |
| Bank | nothing | `bank_ref` (the HMAC already on-chain) |
| Rate | `rate_min..rate_max` | exact executed rate, CBN reference rate |
| Date | CBN reference date (exact) | ledger the receipt was written in |
| Gap | `max_gap_bps` (upper bound) | exact gap |
| Fee | `max_fee_usdc` (upper bound) | exact fee |
| Amount | `ngn_min..ngn_max` | exact naira, gross USDC |
| Checker | `context` | |

Bands instead of exact values are deliberate. Receipts are public on-chain, so
an exact rate and exact naira amount would point straight at one receipt and
undo the privacy. Choose bands wide enough that several receipts on that date
fit them. The reference date is exact because the brief asked for it; many
receipts share a date.

`receipt_tag = Poseidon(leaf, secret)` is the same for every proof about one
receipt. A checker can use it to see that two proofs are about the same receipt
(or to refuse a second claim on one receipt); it does not reveal which receipt.
It does not depend on `context`, on purpose: two checkers who compare notes can
see that proofs shown to each of them are about the same receipt. A payee who
wants proofs to different checkers to be unlinkable can't get that from this
circuit; that would need a tag that includes `context`, which is a new circuit,
a new trusted setup and a new deployment.

`context` is chosen by the checker, for example a hash of their request or their
name. A proof made for `context = 0` can be shown to anyone; a proof made for a
checker's context is useful only to them.

## Security notes

- **Existing rules are untouched.** `commit_receipt` and the view functions are
  new; `run_payroll`, `record_payout`, `mark_bank_paid`, `mark_refunded` and the
  destination rules are unchanged, and committing writes only tree storage.
  Only the settler commits a single payout; only the payee's owner commits a
  payroll leg. Only paid receipts can be committed, so a later refund cannot
  leave a proof of a payment that did not happen.
- **Bound to the on-chain receipt.** The leaf is computed by the contract from
  the stored receipt, and the root must be one the contract produced
  (`is_known_root`). A proof cannot claim a receipt the contract did not write.
- **Malleability.** A Groth16 proof can be re-randomised into a different-looking
  proof of the *same* statement, but it cannot be moved to other public inputs.
  So nothing that matters changes: the claim, `context` and `receipt_tag` are
  fixed. Do not use the proof bytes as an identifier; use `receipt_tag`.
  `verify_receipt_proof` answers `false` for public inputs that are not reduced
  field elements, so the same claim cannot be written two ways.
- **Range checks.** Every bounded value is range-checked to 64 bits in the
  circuit before comparing, so field wrap-around cannot fake a comparison.
- **Who can prove a payout.** Single payouts: the secret is derived from
  `PROOF_SECRET` on Payline's servers (HMAC per payout), and `commit_receipt` for
  a payout is signed by the settler key, which picks the holder. Payouts have no
  payee account on chain to ask, so this can't be the recipient's own choice.
  Payline proves on the organization's request through the API and hands the
  proof to the payee. This is custodial: whoever holds the settler key and
  `PROOF_SECRET` can make or withhold these proofs. Payroll legs: the payee owner commits with their own random
  secret and proves themselves, so Payline never knows it. Losing that secret
  only means that receipt can no longer be proved.

## Trusted setup

Groth16 needs a trusted setup; it is not transparent.

- **Phase 1** (circuit-independent): the Privacy & Scaling Explorations
  Perpetual Powers of Tau, `ppot_0080_14.ptau` (2^14 constraints, 80
  contributions), from PSE's public bucket. The script refuses the file unless its
  SHA-256 is `3ca1149e9349b22b0ee0649399cfb787677129b7b1189d1899fc0d615d9583db`.
  (The older Hermez `powersOfTau28_hez_final_14.ptau` links now answer 403.)
  `snarkjs powersoftau verify` on the whole file did not finish in ten minutes on
  the build machine, so phase 1 was not re-verified here; we rely on the pinned
  hash and on `snarkjs zkey verify`, which checks the phase-2 key against it.
- **Phase 2** (this circuit): `snarkjs groth16 setup` plus contributions, then
  `snarkjs zkey verify` ("ZKey Ok!"). If every contributor to phase 2 colluded
  or kept their randomness, they could forge proofs for this circuit.
- **The committed testnet key comes from a single contribution.** The key in
  the repo and in the deployed registry,
  `packages/zk/artifacts/payline_receipt.zkey` (SHA-256
  `88eb899c2628d5d1add5cc4d8ce6f2b39e6a5a8ae8e1b51f7e704ba178c9ec3f`), was made
  with one contribution by whoever ran the setup, and that older script passed
  the entropy on the command line. Anyone who saw that entropy could forge any
  private-receipt proof. It is fine for a testnet demo and **must be replaced by
  a multi-party ceremony (below) before any real use.** It is not regenerated
  here, because a new key needs a new verifier deployment.

### A multi-party ceremony

`packages/zk/scripts/setup.ts` now takes each contribution's randomness from
the OS's random source inside the process and gives it to snarkjs on stdin, so
it never appears on a command line, in shell history or in a log. The steps:

1. **Coordinator:** `pnpm -F @payline/zk trusted-setup init` compiles the
   circuit, checks the Powers of Tau hash and writes
   `packages/zk/build/ceremony/payline_receipt_0000.zkey`. Publish its SHA-256.
2. **Each contributor, in turn, on their own machine:**
   `pnpm -F @payline/zk trusted-setup contribute <previous.zkey> <next.zkey> "<name>"`,
   then publish the printed contribution hash and the output's SHA-256, and pass
   the output on. There is no secret to keep or destroy: the randomness never
   left the process. Use independent people and machines; one honest
   contributor is enough.
3. **Coordinator:** announce in advance a public beacon nobody can predict (for
   example a drand round or a block hash at a stated future height), then
   `pnpm -F @payline/zk trusted-setup beacon <last.zkey> <final.zkey> <beacon hex> 10`.
4. **Coordinator:** `pnpm -F @payline/zk trusted-setup finalize <final.zkey>`
   verifies the whole chain against the circuit and phase 1, installs the key,
   writes `artifacts/setup-transcript.txt` (every contribution's hash, from
   `snarkjs zkey verify`) and `contracts/payline_registry/src/zk_vk.rs`. Then run
   `pnpm -F @payline/zk fixture`, rebuild and redeploy the registry.

Anyone can re-run `snarkjs zkey verify` on the published final key to check the
transcript. `pnpm -F @payline/zk trusted-setup` with no command still does a
single-contribution setup, for testnet only.
- The verification key is compiled into the contract (`src/zk_vk.rs`), so a new
  key means a new deployment, and `artifacts/` must stay the matching set: the
  zk package's tests check that `verification_key.json` and `zk_vk.rs` hold the
  same key. Rerunning `trusted-setup` makes a new key; run `pnpm -F @payline/zk
  fixture` after it to remake the contract tests' proof.

## Circuit

`circuits/payline_receipt.circom`, `PaylineReceipt(16)`, 8,267 constraints
compiled with `circom2 --O2` (without `--O2` it is about 16,600, over the 2^14
Powers of Tau file): 30 Poseidon(2) hashes (12 for the leaf,
16 for the path, the holder and the tag), ten 64-bit range checks and six
comparisons.

- Public inputs, in order: `root, rate_min, rate_max, reference_date, max_gap,
  max_fee_usdc, ngn_min, ngn_max, context`. Output: `receipt_tag`.
  `max_gap = max_gap_bps + 2^31`, so a negative gap is a field element.
- Private inputs: the receipt's fields, `secret`, the path and its direction bits.
- Leaf: a Poseidon chain from the constant "payline-receipt-v1" over
  `[source, bank_hi, bank_lo, gross_usdc, ngn_out, executed_rate, reference_rate,
  reference_date, gap + 2^31, fee_usdc, ledger, holder]`, where
  `source = kind·2^128 + id·2^64 + payee` (kind 0 payroll, 1 payout) and
  `bank_hi`/`bank_lo` are the two halves of `bank_ref`.

The contract (`zk.rs`), the TypeScript package (`packages/zk`) and the circuit
use the same layout; the contract and TypeScript tests share a leaf test vector,
and both check Poseidon against circomlib's `Poseidon(1, 2)`.

Stellar's Poseidon host function is the permutation; the contract calls it as
circomlib's `Poseidon(2)` (state `[0, a, b]`, t = 3, 8 full and 57 partial
rounds, circomlib's constants copied from soroban-env-host 30.0.1's test vectors).

## Cost

`commit_receipt` hashes 12 + 16 times; the native test measures about 31M CPU
instructions, inside the 100M per-transaction limit. `verify_receipt_proof` is a
10-point `g1_msm` and a 4-pair `pairing_check`; with the real key and a real
proof the native test measures about 29M CPU instructions. Proving takes about
3 seconds on one core in Node.

## The API

`GET /v1/receipts/{id}/private-proof` (see `openapi.yaml`): the organization that
made the payout asks for a proof with bounds in the API's usual units:

```
GET /v1/receipts/po_.../private-proof?rate_min=1500&rate_max=1600&max_gap_bps=150
    &max_fee_usdc=1&amount_ngn_min=40000&amount_ngn_max=60000&context=0x2a
```

The answer holds `proof` (`a`, `b`, `c` as hex) and `claim` in the contract's
units, ready for `verify_receipt_proof`. It names no payout, payee or bank. The
route answers `private_proofs_unavailable` until the server has `PROOF_SECRET`
and the circuit files, `receipt_not_committed` before the anchor commits the
receipt, and `claim_not_provable` (before any proving work) when the receipt is
outside the bounds.

## Status

Built and tested on the branch: the contract side (tree, `commit_receipt`, the
Groth16 verifier and the views), the circuit, compiled, with its trusted setup
and real verification key, the snarkjs prover (`@payline/zk/snarkjs`), the API
route and the anchor's commit step. The contract tests verify a real proof of a
committed receipt and refuse it for a tampered proof, a changed bound, another
`context` or tag, and a root the contract never produced. Run live on testnet on 18 Dec, and again on 21 Dec on the redeployed registry,
with `pnpm smoke:private-receipt`: commit `fecd03b76767...`, a proof from the API, and `verify_receipt_proof` returning
true, then false with `ngn_min` moved by one kobo and with another `context`.
The proof and claim are under `privateReceipt` in `deploy/testnet.json`.

`snarkjs`, `circomlib` and `circom2` are GPL-3.0, while Payline is MIT. `snarkjs`
runs inside the API to make proofs; `circomlib` and `circom2` are only used to
build the circuit.

## Testnet walkthrough

Run this with your own keys; nothing here touches mainnet.

1. The circuit files and the key are already in the repo
   (`packages/zk/artifacts`, `src/zk_vk.rs`). To make your own key instead, run
   `pnpm -F @payline/zk trusted-setup` (compiles the circuit, checks the Powers of
   Tau file's hash, makes the phase-2 key with one contribution, and writes
   `zk_vk.rs`), then `pnpm -F @payline/zk fixture`. For anything beyond testnet,
   use the multi-party ceremony under "Trusted setup".
2. Rebuild and test the contract: `cd contracts && cargo test && stellar contract build`.
   The proof tests (valid proof accepted, tampered proof and inputs rejected)
   run against the committed key.
3. Redeploy: `pnpm deploy:registry`, then put the new contract id in
   `PAYLINE_CONTRACT_ID` for the anchor and the API, and run `pnpm setup:testnet`
   as for any redeploy.
4. Set the same `PROOF_SECRET` (32+ random bytes, hex; `pnpm setup:testnet`
   creates one in `.env`) on the anchor and the API and restart both.
5. Run `pnpm smoke:private-receipt`, which does steps 5 to 7 for you. On the
   public Nomba sandbox a payout never reaches `paid`, so run the anchor with
   `SANDBOX_ASSUME_PAID_AFTER_SECONDS=20` (sandbox only; the bank reference then
   starts with `sandbox-assumed-`). By hand: make a payout and let it reach `paid`. The anchor log
   shows the commit; `receipt_commitment(Payout(id))` now returns its index.
6. Ask the API for a proof with bounds around the payout:
   `GET /v1/receipts/{id}/private-proof?...` as above.
7. Verify it as a stranger would, with no Payline code:
   `stellar contract invoke --id $PAYLINE_CONTRACT_ID --network testnet --send=no -- verify_receipt_proof --proof '{"a":"…","b":"…","c":"…"}' --claim '{…}'`
   It prints `true`. Change any bound (for example `ngn_min`) and it prints `false`.
