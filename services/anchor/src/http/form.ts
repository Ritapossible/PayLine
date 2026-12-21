/**
 * The SEP-24 withdrawal form, served by the anchor itself so any Stellar
 * wallet can use it without the Payline website. Plain server-rendered HTML:
 * no scripts, every value escaped, a strict Content-Security-Policy.
 *
 * Two steps, so the user sees the bank's account name before anything is
 * committed: "check" asks the bank for the name; "confirm" fixes the quote
 * and opens the payout. The wallet then sends the USDC.
 */
import type { Bank } from "@payline/bank-rail";
import { NGN_DECIMALS, USDC_DECIMALS, formatUnits, maskAccount } from "@payline/shared";
import type { QuoteRow } from "../store.js";

export const FORM_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors *; base-uri 'none'";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

const LABEL = "Live Stellar Testnet settlement · sandbox bank payout";

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Payline</title>
<style>
  :root { color-scheme: light dark; --ink: #1d1b18; --muted: #6b665e; --line: #ddd6cb; --bg: #f8f6f2; --card: #fff; --accent: #1d1b18; --bad: #b42318; --ok: #157f3b; }
  @media (prefers-color-scheme: dark) { :root { --ink: #f2efe9; --muted: #a8a299; --line: #3a3631; --bg: #151412; --card: #1f1d1a; --accent: #f2efe9; } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; color: var(--ink); background: var(--bg); }
  main { max-width: 30rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
  .label { font-size: .75rem; color: var(--muted); margin: 0 0 1.25rem; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.1rem; }
  label { display: block; font-size: .85rem; font-weight: 600; margin: .9rem 0 .3rem; }
  input, select { width: 100%; font: inherit; padding: .6rem .7rem; border: 1px solid var(--line); border-radius: 10px; background: transparent; color: inherit; }
  button { margin-top: 1.1rem; width: 100%; font: inherit; font-weight: 600; padding: .7rem; border: 0; border-radius: 10px; background: var(--accent); color: var(--bg); cursor: pointer; }
  .row { display: flex; justify-content: space-between; gap: 1rem; padding: .45rem 0; border-bottom: 1px solid var(--line); font-size: .92rem; }
  .row:last-child { border-bottom: 0; }
  .row span:first-child { color: var(--muted); }
  .error { color: var(--bad); font-size: .9rem; margin: .75rem 0 0; }
  .ok { color: var(--ok); font-weight: 600; }
  .mono { font-family: ui-monospace, monospace; font-size: .85rem; word-break: break-all; }
  .muted { color: var(--muted); font-size: .85rem; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export interface FormValues {
  readonly bankCode?: string;
  readonly accountNumber?: string;
  readonly amount?: string;
}

/** Step 1: bank, account number and naira amount. */
export function formPage(input: { action: string; token: string; banks: readonly Bank[]; values?: FormValues; error?: string }): string {
  const v = input.values ?? {};
  const options = input.banks
    .map((b) => `<option value="${escapeHtml(b.code)}"${b.code === v.bankCode ? " selected" : ""}>${escapeHtml(b.name)}</option>`)
    .join("");
  return page(
    "Withdraw to a Nigerian bank",
    `<h1>Withdraw to a Nigerian bank</h1>
<p class="label">${LABEL}</p>
<form class="card" method="post" action="${escapeHtml(input.action)}">
  <input type="hidden" name="token" value="${escapeHtml(input.token)}">
  <input type="hidden" name="step" value="check">
  <label for="bank_code">Bank</label>
  <select id="bank_code" name="bank_code" required><option value="">Choose a bank</option>${options}</select>
  <label for="account_number">Account number</label>
  <input id="account_number" name="account_number" inputmode="numeric" pattern="[0-9]{10}" maxlength="10" required value="${escapeHtml(v.accountNumber ?? "")}">
  <label for="amount">Naira the account receives</label>
  <input id="amount" name="amount" inputmode="decimal" placeholder="50000" required value="${escapeHtml(v.amount ?? "")}">
  ${input.error ? `<p class="error" role="alert">${escapeHtml(input.error)}</p>` : ""}
  <button type="submit">Check the account</button>
</form>
<p class="muted">The bank confirms the account name before anything is fixed. Nothing is sent until you approve the payment in your wallet.</p>`,
  );
}

/** Step 2: the bank's account name and an indicative total, to confirm. */
export function confirmPage(input: {
  action: string;
  token: string;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  amount: string;
  indicativeUsdc: string;
}): string {
  return page(
    "Confirm the account",
    `<h1>Confirm the account</h1>
<p class="label">${LABEL}</p>
<div class="card">
  <div class="row"><span>Account name</span><strong>${escapeHtml(input.accountName)}</strong></div>
  <div class="row"><span>Bank</span><span>${escapeHtml(input.bankName)}</span></div>
  <div class="row"><span>Account</span><span class="mono">${escapeHtml(maskAccount(input.accountNumber))}</span></div>
  <div class="row"><span>They receive</span><span>₦${escapeHtml(input.amount)}</span></div>
  <div class="row"><span>About</span><span>${escapeHtml(input.indicativeUsdc)} USDC, fee included</span></div>
</div>
<form method="post" action="${escapeHtml(input.action)}">
  <input type="hidden" name="token" value="${escapeHtml(input.token)}">
  <input type="hidden" name="step" value="confirm">
  <input type="hidden" name="bank_code" value="${escapeHtml(input.bankCode)}">
  <input type="hidden" name="account_number" value="${escapeHtml(input.accountNumber)}">
  <input type="hidden" name="amount" value="${escapeHtml(input.amount)}">
  <button type="submit">Fix the rate and continue</button>
</form>
<p class="muted">The exact USDC is fixed on the next step, for a limited time. Every payout gets an on-chain receipt with the rate and its gap to the CBN rate.</p>`,
  );
}

/** Step 3: what the wallet must send. The wallet reads the same from GET /sep24/transaction. */
export function readyPage(input: { quote: QuoteRow; anchorAccount: string; memo: string; deadline: Date }): string {
  const q = input.quote;
  return page(
    "Ready to send",
    `<h1>Return to your wallet</h1>
<p class="label">${LABEL}</p>
<div class="card">
  <p class="ok">The rate is fixed.</p>
  <div class="row"><span>Account name</span><strong>${escapeHtml(q.accountName)}</strong></div>
  <div class="row"><span>They receive</span><span>₦${escapeHtml(formatUnits(q.amountKobo, NGN_DECIMALS, NGN_DECIMALS))}</span></div>
  <div class="row"><span>Send exactly</span><strong>${escapeHtml(formatUnits(q.totalUsdc, USDC_DECIMALS, USDC_DECIMALS))} USDC</strong></div>
  <div class="row"><span>Payline fee (included)</span><span>${escapeHtml(formatUnits(q.feeUsdc, USDC_DECIMALS, USDC_DECIMALS))} USDC</span></div>
  <div class="row"><span>To</span><span class="mono">${escapeHtml(input.anchorAccount)}</span></div>
  <div class="row"><span>Memo (id)</span><span class="mono">${escapeHtml(input.memo)}</span></div>
  <div class="row"><span>Before</span><span>${escapeHtml(input.deadline.toISOString().replace("T", " ").slice(0, 16))} UTC</span></div>
</div>
<p class="muted">Your wallet has these details and will ask you to approve the payment. A different amount, a missing memo or a late payment is returned to the sender.</p>`,
  );
}

export function messagePage(title: string, message: string): string {
  return page(title, `<h1>${escapeHtml(title)}</h1><p class="label">${LABEL}</p><div class="card"><p>${escapeHtml(message)}</p></div>`);
}

/** The public more_info_url page: status and amounts, the account number masked. */
export function statusPage(input: { id: string; status: string; quote: QuoteRow | null; receiptTx: string | null; explorer: string }): string {
  const q = input.quote;
  const rows = [
    `<div class="row"><span>Transaction</span><span class="mono">${escapeHtml(input.id)}</span></div>`,
    `<div class="row"><span>Status</span><strong>${escapeHtml(input.status.replace(/_/g, " "))}</strong></div>`,
    ...(q
      ? [
          `<div class="row"><span>Naira</span><span>₦${escapeHtml(formatUnits(q.amountKobo, NGN_DECIMALS, NGN_DECIMALS))}</span></div>`,
          `<div class="row"><span>USDC</span><span>${escapeHtml(formatUnits(q.totalUsdc, USDC_DECIMALS, USDC_DECIMALS))}</span></div>`,
          `<div class="row"><span>Bank</span><span>${escapeHtml(q.bankName)} ${escapeHtml(maskAccount(q.accountNumber))}</span></div>`,
          `<div class="row"><span>Gap to CBN rate</span><span>${escapeHtml((q.gapBps / 100).toFixed(2))}%</span></div>`,
        ]
      : []),
    ...(input.receiptTx
      ? [`<div class="row"><span>On-chain receipt</span><a class="mono" href="${escapeHtml(`${input.explorer}/tx/${input.receiptTx}`)}">${escapeHtml(input.receiptTx.slice(0, 12))}…</a></div>`]
      : []),
  ];
  return page("Withdrawal", `<h1>Withdrawal</h1><p class="label">${LABEL}</p><div class="card">${rows.join("")}</div>`);
}
