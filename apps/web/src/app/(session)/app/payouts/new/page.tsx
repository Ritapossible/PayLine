"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ArrowLeft, BadgeCheck, Check } from "lucide-react";
import { Countdown, ErrorPanel, InlineError, RateLines, useCountdown } from "@/components/app/common";
import { Button, Card, cx, Field, Input, Notice, PageHeader, Select } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { ngn, parseNgnInput } from "@/lib/money";
import { errorMessage } from "@/lib/source";
import type { Quote, ResolvedAccount } from "@/lib/types";
import { SANDBOX_NAME_NOTE, SETTLEMENT_LABEL } from "@/lib/types";

const STEPS = ["Recipient", "Amount and quote", "Confirm"];

function Steps({ at }: { at: number }) {
  return (
    <ol className="flex flex-wrap items-center gap-2 text-sm">
      {STEPS.map((s, i) => (
        <li key={s} className="flex items-center gap-2">
          <span className={cx("grid size-6 place-items-center rounded-full text-xs font-semibold", i < at ? "bg-ok text-white" : i === at ? "bg-ink text-white" : "bg-card text-muted ring-1 ring-line-strong")}>
            {i < at ? <Check className="size-3.5" aria-hidden /> : i + 1}
          </span>
          <span className={i === at ? "font-medium" : "text-muted"}>{s}</span>
          {i < STEPS.length - 1 && <span className="mx-1 h-px w-8 bg-line-strong" />}
        </li>
      ))}
    </ol>
  );
}

function newReference(): string {
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
  return `PAY-${stamp}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

export default function NewPayout() {
  const router = useRouter();
  const { source } = useSession();
  const banks = useData((s) => s.banks());

  const [bankCode, setBankCode] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [account, setAccount] = useState<ResolvedAccount | null>(null);
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [reference, setReference] = useState(newReference);
  const [busy, setBusy] = useState<"resolve" | "quote" | "pay" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const secondsLeft = useCountdown(quote?.expires_at);

  const step = !account ? 0 : !quote ? 1 : 2;

  async function attempt<T>(kind: "resolve" | "quote" | "pay", run: () => Promise<T>): Promise<T | null> {
    setBusy(kind);
    setError(null);
    try {
      return await run();
    } catch (e) {
      setError(errorMessage(e));
      return null;
    } finally {
      setBusy(null);
    }
  }

  async function resolve(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    if (!/^\d{10}$/.test(accountNumber)) return setError("Nigerian account numbers are 10 digits.");
    const found = await attempt("resolve", () => source.resolveAccount({ bank_code: bankCode, account_number: accountNumber }));
    if (found) setAccount(found);
  }

  async function getQuote(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    const amountNgn = parseNgnInput(amount);
    if (!amountNgn) return setError("Enter a naira amount, like 50,000.");
    const q = await attempt("quote", () => source.createQuote({ amount_ngn: amountNgn, bank_code: bankCode, account_number: accountNumber }));
    if (q) setQuote(q);
  }

  async function pay() {
    if (!source || !quote) return;
    const payout = await attempt("pay", () => source.createPayout({ quote_id: quote.id, reference: reference.trim() }));
    if (payout) router.push(`/app/payouts/${payout.id}`);
  }

  if (banks.error) return <ErrorPanel error={banks.error} retry={banks.reload} />;

  return (
    <div className="space-y-8">
      <Link href="/app/payouts" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Payouts
      </Link>
      <PageHeader eyebrow="New payout" title="Pay a Nigerian bank account" description="The bank confirms whose account it is before any money moves. The quote holds for a few minutes." />
      <Steps at={step} />

      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-4">
          <Card className="p-6">
            <form onSubmit={resolve} className="space-y-4">
              <p className="font-semibold">1. Who are you paying?</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Bank">
                  <Select
                    value={bankCode}
                    onChange={(e) => {
                      setBankCode(e.target.value);
                      setAccount(null);
                      setQuote(null);
                    }}
                    required
                    disabled={!banks.data}
                  >
                    <option value="">{banks.data ? "Choose a bank" : "Loading banks…"}</option>
                    {banks.data?.map((b) => (
                      <option key={b.code} value={b.code}>
                        {b.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Account number">
                  <Input
                    inputMode="numeric"
                    maxLength={10}
                    placeholder="0123456789"
                    value={accountNumber}
                    onChange={(e) => {
                      setAccountNumber(e.target.value.replace(/\D/g, ""));
                      setAccount(null);
                      setQuote(null);
                    }}
                    className="font-mono"
                    required
                  />
                </Field>
              </div>
              {account ? (
                <div className="flex items-center gap-3 rounded-2xl bg-ok-soft px-4 py-3 text-sm text-ok">
                  <BadgeCheck className="size-5 shrink-0" aria-hidden />
                  <span>
                    Nomba&apos;s sandbox named <b className="font-semibold">{account.account_name}</b> for {account.bank_name} {account.account_number}.
                    <span className="mt-0.5 block text-xs opacity-80">{SANDBOX_NAME_NOTE}</span>
                  </span>
                </div>
              ) : (
                <Button type="submit" variant="secondary" busy={busy === "resolve"} disabled={!bankCode || accountNumber.length !== 10}>
                  Check the account name
                </Button>
              )}
            </form>
          </Card>

          <Card className={cx("p-6 transition-opacity", !account && "pointer-events-none opacity-50")}>
            <form onSubmit={getQuote} className="space-y-4">
              <p className="font-semibold">2. How much naira should arrive?</p>
              <Field label="Amount in naira" hint="The exact amount the bank account receives.">
                <div className="relative">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted">₦</span>
                  <Input
                    inputMode="decimal"
                    placeholder="50,000"
                    value={amount}
                    onChange={(e) => {
                      setAmount(e.target.value);
                      setQuote(null);
                    }}
                    className="tabular pl-8"
                    disabled={!account}
                  />
                </div>
              </Field>
              <Field label="Your reference" hint="Send the same reference again and you get the same payout, never a second one.">
                <Input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={64} className="font-mono" disabled={!account} />
              </Field>
              {!quote && (
                <Button type="submit" busy={busy === "quote"} disabled={!account || !amount}>
                  Get a quote
                </Button>
              )}
            </form>
          </Card>
          <InlineError message={error} />
        </div>

        <div className="lg:sticky lg:top-24 lg:self-start">
          <Card className="p-6">
            <div className="flex items-center justify-between">
              <p className="font-semibold">3. Review the quote</p>
              {quote && <Countdown until={quote.expires_at} />}
            </div>
            {quote ? (
              <>
                <div className="mt-4 rounded-2xl bg-canvas px-4 py-1">
                  <RateLines
                    amountNgn={quote.amount_ngn}
                    executedRate={quote.executed_rate}
                    referenceRate={quote.reference_rate}
                    referenceDate={quote.reference_date}
                    gapBps={quote.gap_bps}
                    feeUsdc={quote.fee_usdc}
                    payUsdc={quote.pay_usdc}
                    totalUsdc={quote.total_usdc}
                  />
                </div>
                <p className="mt-4 text-sm text-muted">
                  To <b className="text-ink">{quote.bank.account_name}</b> · {quote.bank.name} {quote.bank.account_number}
                </p>
                {secondsLeft === 0 ? (
                  <Button className="mt-5 w-full" variant="secondary" onClick={() => setQuote(null)}>
                    Get a fresh quote
                  </Button>
                ) : (
                  <Button className="mt-5 w-full" size="lg" arrow onClick={pay} busy={busy === "pay"}>
                    Create payout for {ngn(quote.amount_ngn)}
                  </Button>
                )}
                <p className="mt-3 text-xs text-muted">Next you send the USDC total to this payout&apos;s own deposit address. If the bank can&apos;t be paid, the USDC goes back to the wallet that sent it.</p>
              </>
            ) : (
              <p className="mt-4 text-sm text-muted">Check the account name and enter an amount. The quote shows our rate, the CBN official rate, the gap and the fee on its own line.</p>
            )}
          </Card>
          <div className="mt-4">
            <Notice tone="info">{SETTLEMENT_LABEL}</Notice>
          </div>
        </div>
      </div>
    </div>
  );
}
