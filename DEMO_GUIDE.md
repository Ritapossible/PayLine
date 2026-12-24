# PayLine demo guide

A step-by-step script for recording the demo on a phone. Everything runs on
Stellar testnet with test USDC, and the bank is the Nomba sandbox, so nothing
real moves. Every step gives you a Stellar Expert link to show as proof.

Site: https://payline.r3ta.xyz

## Before you record

- Sign in once with email on your phone and check your passkey wallet shows a
  balance (tap **Get 25 test USDC** if it is low; one claim a day).
- Use a sandbox bank account, never your own: pick **GTBank (058)** and a
  made-up 10-digit number such as `0123456789`.
- Keep payouts small, about ₦1,500 to ₦5,000.

## 1. No sign-in: an AI agent pays a bank (x402)

1. Open the site and tap **Try the demo** (or go to `/demo`).
2. In the live step, enter an amount and tap **Send it on testnet**.
3. Show the steps as they tick: **Quote fixed → USDC paid over x402 →
   Receipt written on-chain → Naira sent to the bank**.
4. Tap the Stellar Expert link to show the real testnet transaction.

What to say: an agent pays with USDC over x402, with no account and no API
key. Spending limits are checked in code before anything settles.

## 2. No sign-in: a payroll run

1. On the same page, scroll to **Run the demo payroll** and tap it.
2. Show the result: Ada (70% naira, 30% USDC), Tunde (all naira) and Ada's AI
   agent, all paid in **one** Stellar transaction.
3. Open the transaction and a receipt.

What to say: everyone is paid in one transaction, or no one is. Each person
chose their own split, and only they can change it.

## 3. Sign in with email and get test USDC

1. Tap **Sign in → Continue with email or Google**.
2. First time only: make your **passkey wallet** (your phone asks twice).
3. On the dashboard, the black card shows your balance. Tap **Get test USDC**,
   then **Get 25 test USDC**.
4. Show the balance go up and open the Stellar Expert link.

What to say: a passkey wallet needs no extension and no seed phrase, and
PayLine pays its network fees, so you never need XLM.

## 4. Pay a Nigerian bank account from your wallet

1. Tap **Pay a bank account** (or **New payout**).
2. Pick GTBank and type the sandbox number. Show that a name check happens
   before any money moves, but don't dwell on the name: Nomba's sandbox makes
   up a random one on every lookup.
3. Enter a naira amount. Show the quote: **our rate, the CBN official rate,
   the gap, and the fee on its own line**.
4. Create the payout, then approve the USDC with your passkey.
5. Watch it move to **paid**, then open the receipt and its transaction.

What to say: you see the name, the rate and the fee first. The receipt is
written on Stellar and anyone can check it.

6. On the receipt, point at the **Bank reference** (`API-TRANSFER-…`). That is
   Nomba's own transfer id, issued by Nomba's server, not by PayLine.

What to say: "The bank leg uses Nomba's sandbox: real API calls and real Nomba
transaction ids, but no real naira moves on testnet."

## 4b. Prove the bank call is real, not simulated

1. Open `/judge` and scroll to **The bank's answer, signed and checked on
   chain**. Press **Read it now**: it reads the proof live from the contract.
2. Point at **Nomba answered** (`00 SUCCESS`, status `PENDING_BILLING`), the
   **proved amount** matching the receipt, and **Signed by** (Reclaim's
   attestor).
3. Click **prove_transfer transaction** to open it on stellar.expert.
4. Optional: in a terminal, run `pnpm smoke:bank`. It fetches Nomba's live bank
   list, checks an account and gets a transfer id back.

What to say: "An independent attestor signed Nomba's actual reply, and a
contract on Stellar checked it. PayLine can't fake this. It proves Nomba
accepted the transfer; the sandbox never moves real money."

Keep the label "Live Stellar Testnet settlement · sandbox bank payout" on
screen, and never say real naira was paid.

## 5. Show the proof page (for judges)

Open `/judge`. It runs live checks against the chain and lists every proven
transaction, including the **Circle CCTP** transfer from Base Sepolia to
Stellar and refused attacks (redirecting someone's pay, overspending an agent).

## Do you need XLM?

- **Passkey wallet (email or Google sign-in):** no. PayLine pays the fees.
- **Freighter or Albedo:** yes, a little, for fees. Get it free from Stellar
  Lab's friendbot (the link is on the dashboard).

## Circle CCTP: add USDC from Base

On the dashboard, tap **Add USDC from Base** (or the menu item **Add from
Base**). You need an EVM wallet: on a phone, open payline.r3ta.xyz inside the
**MetaMask app's browser**.

1. In MetaMask, get Base Sepolia test ETH for gas and test USDC from
   faucet.circle.com (pick Base Sepolia).
2. Tap **Connect wallet**, enter an amount (1 to 5 USDC) and tap **Send to
   Stellar**. Confirm twice in MetaMask: approve, then send.
3. Show the steps: burn on Base, Circle attests (about 20 minutes), USDC
   minted on Stellar. You can leave and come back.
4. Show both links: the burn on Basescan and the receive on Stellar Expert.

What to say: no bridge and no wrapped token. Circle burns USDC on Base and
mints native USDC on Stellar, straight into your passkey wallet (or the
company treasury if you run payroll).
