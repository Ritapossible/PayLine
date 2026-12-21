# zkTLS proof of the naira payout

Live Stellar Testnet settlement · sandbox bank payout.

The contract has always proved the USDC side of a payout: the deposit, the rate, the fee and the receipt. The bank side rested on the anchor's word: "Nomba accepted transfer `API-TRANSFER-…`". With a bank proof, the bank's own answer is signed by a third party who watched the HTTPS session, and a Soroban contract checks that signature and binds it to the receipt. Nobody has to trust the anchor's log.

## What is proved

For one receipt (`Payout(id)` or `Payroll(run, payee)`), `payline_bank_proof` stores:

- that Nomba's transfer endpoint answered `code` `00` (or `201`), `description` `SUCCESS`
- the transfer's `status` (for example `PENDING_BILLING`) and Nomba's transfer id
- that the request asked for exactly the receipt's naira amount (`ngn_out`)
- that the request carried the reference derived from the receipt: `pl-po-<payout>` or `pl-pr-<run>-<payee>`
- the attestor that signed it, and when it saw the response

The account number, account name and bank code are secret parameters: they are not in the claim and never go on chain. The receipt names the account only through its `bank_ref` HMAC, and the proof does not check the account (see "Honest limits").

When Nomba sandbox credentials are set (`NOMBA_CLIENT_ID`, `NOMBA_CLIENT_SECRET`, `NOMBA_ACCOUNT_ID`), the proved request carries the access token and account id as zk-fetch secret headers: they reach Nomba inside TLS but are redacted from the claim. The transfer then lands in the same Nomba account the anchor later reads its status from.

## How it works

1. The anchor writes the receipt on chain first, as before (`record_payout` or `run_payroll`).
2. It sends the Nomba transfer through [Reclaim Protocol](https://reclaimprotocol.org)'s attestor with zk-fetch (`services/anchor/src/reclaim-prover.ts`). The attestor relays the TLS session to `sandbox.nomba.com`, checks the response against a regex, and signs a claim over the request parameters, the extracted fields and a context string `payline:<reference>`.
3. The anchor stores the claim (`bank_proof` on the payout or payroll leg) and, on the next worker tick, calls `prove_transfer(source, claim)` (`services/anchor/src/bank-proofs.ts`). Anyone could submit it: the call needs no signer.
4. The contract (`contracts/payline_bank_proof`):
   - reads the receipt from the registry it was deployed with, and refuses one with no naira leg
   - checks that the claimed amount equals the receipt's `ngn_out`
   - rebuilds the request parameters byte for byte from the receipt (endpoint, body template, reference, amount, headers and regex) and the context from the reference and the extracted fields
   - hashes them into Reclaim's claim identifier, rebuilds the signed message (EIP-191) and recovers the secp256k1 signer
   - accepts the claim only if the signer is in its fixed attestor list, the timestamp is not in the future, and no proof exists yet for that receipt
   - stores the proof (`proof(source)`) and emits `bank_proved`

Because the contract rebuilds the request itself, a claim for another endpoint, amount, reference or response cannot pass, and a valid claim for one receipt cannot be reused for another.

## Why the transfer and the proof are one request

Nomba's sandbox has no idempotency: the same `merchantTxRef` sent twice makes two transfers. So the proof cannot be taken by "replaying" a request after the fact. The zk-fetch call is the transfer itself, with one attempt and no retry. That decides the failure handling (`packages/bank-rail/src/bank-proof.ts`):

| What happened | Meaning | What the anchor does |
|---|---|---|
| Reclaim refused before contacting the attestor (bad token, quota used, Reclaim unreachable) | Nomba never saw the transfer | Sends it the plain way, without a proof |
| The attestor reports Nomba answered 4xx | Nomba refused; the attestor signs only 2xx answers | Refunds the USDC, as for any refusal |
| Anything else (timeout, lost connection, 5xx) | The transfer may or may not exist | `outcome_unknown`: never resent, left for a status check or a person |
| A proof that does not match the transfer | Should not happen | `outcome_unknown` |

## Live run (21 Dec 2026)

`pnpm smoke:anchor` with `RECLAIM_ORG_SECRET` and `BANK_PROOF_CONTRACT_ID` set:

- `payline_bank_proof`: [`CCRCOL2E…WLJN`](https://stellar.expert/explorer/testnet/contract/CCRCOL2E2XGRGFDRSD6UK7FMIZ3EIPCPFTMYKF6HTERY65IAWSQ5WLJN), deployed in [`5cd28454…`](https://stellar.expert/explorer/testnet/tx/5cd28454c15f94f5d3af9cbe5ca37b1541ecbf96523f95f6d3a391676f91ce56), bound to registry `CA6XG37G…LKL`
- Payout(1005), ₦1,500 to GTBank: receipt in [`102458ca…`](https://stellar.expert/explorer/testnet/tx/102458cab4d5256032a9e1c02ff054f7216701a59b303db8e72991e58d754df9), Nomba `API-TRANSFER-613BB-241aa7b8-cd00-426c-b15d-22dbda7237c3` `PENDING_BILLING`, proof checked and stored in [`215fcd6d…`](https://stellar.expert/explorer/testnet/tx/215fcd6d403d030da52f40631cf2e50b585dc30faab5f532b2287a90ab08853e), signed by attestor `0x244897572368eadf65bfbc5aec98d8e5443a9072`
- A refused transfer (Nomba's insufficient-balance test account) was refunded; the attestor signed nothing for it

Read it yourself on `/judge` ("zkTLS bank proof"), or simulate `proof(Payout(1005))` on the contract. The contract's tests (`contracts/payline_bank_proof/src/test.rs`) verify a real Reclaim proof and show that changing any field breaks it.

## Honest limits

- **Accepted, not settled.** The proof shows the bank accepted the transfer (`PENDING_BILLING`), not that the money arrived. Nomba's public sandbox never reports a final status; with sandbox credentials set, the anchor reads the final status from Nomba's status endpoint, but that answer is not proved. With a partner that reports settlement, the same contract design proves the final status.
- **The account is not on chain.** The proof does not show which account the anchor used, only that the request matched the receipt's amount and reference. An anchor could, in principle, send the right amount and reference to another account. Revealing a salted hash of the account in the claim would close this; it needs a change to the request template.
- **One attestor.** The contract trusts Reclaim's attestor key `0x2448…9072`. A dishonest attestor could sign a false claim. The list is fixed at deploy time; a new key or a change to zk-fetch's request format (for example its `User-Agent: reclaim/0.0.1` header) means deploying a new contract.
- **Not TEE mode.** zk-fetch's TEE path needs a direct TLS connection to Reclaim's enclave. We use the attestor path, which works behind proxies.
- **Quota.** Reclaim's Builder plan includes 25 verifications a month, then $2 each. When the quota runs out the anchor keeps paying, without proofs.
- **Refusals are not proved.** The attestor only signs 2xx answers, so a refusal rests on the anchor's word, as before. The USDC goes back to the payer either way, and the receipt says Refunded.

## Running it

- `RECLAIM_ORG_SECRET`: a Reclaim Builder organisation token (`rorg_…`), issued through Reclaim's MCP server (`issue_org_token`). Anchor server only.
- `BANK_PROOF_CONTRACT_ID`: from `pnpm deploy:bank-proof` (after `stellar contract build --package payline-bank-proof`). The anchor refuses to start if the contract reads another registry or proves another endpoint.

Set both or neither. Without them the anchor pays exactly as before.
