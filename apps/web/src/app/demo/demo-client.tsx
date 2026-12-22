"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowUpRight, Bot, Check, CheckCircle2, FileCheck2, LayoutDashboard, Play, RotateCcw, UserRound } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { Section, SectionIntro, SiteFooter } from "@/components/marketing/blocks";
import { Countdown } from "@/components/app/countdown";
import { RateLines } from "@/components/app/rate-lines";
import { Badge, Button, ButtonLink, Card, CopyButton, Eyebrow, Field, Input, Notice, Select, cx } from "@/components/ui";
import { ngn, parseNgnInput } from "@/lib/money";
import { DEMO_LIMITS, demoBanks, demoQuote, demoResolve } from "@/lib/sample";
import { startSampleSession } from "@/lib/stored-session";
import { SANDBOX_NAME_NOTE, SETTLEMENT_LABEL } from "@/lib/types";
import { DemoPayroll } from "./demo-payroll";
import { LiveDemo } from "./live-demo";

type Resolved = ReturnType<typeof demoResolve>;
type DemoQuote = ReturnType<typeof demoQuote> & { expires_at: string };

const STEPS = [
  { title: "Quote fixed", body: "Rate, CBN rate, gap and fee locked for ten minutes." },
  { title: "USDC received", body: "The exact total reaches the payout's own deposit address." },
  { title: "Receipt written", body: "The contract records both rates, the gap and the fee." },
  { title: "Naira paid", body: "Only after reading the receipt does the bank get paid." },
];

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

function PeopleDemo() {
  const banks = demoBanks();
  const [bank, setBank] = useState("058");
  const [account, setAccount] = useState("0123456789");
  const [amount, setAmount] = useState("50,000");
  const [resolved, setResolved] = useState<Resolved | null>(null);
  const [quote, setQuote] = useState<DemoQuote | null>(null);
  const [busy, setBusy] = useState<"name" | "quote" | "pay" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState(-1);

  const reset = (keepName = false) => {
    if (!keepName) setResolved(null);
    setQuote(null);
    setProgress(-1);
    setError(null);
  };

  async function checkName() {
    reset();
    setBusy("name");
    await pause(450);
    try {
      setResolved(demoResolve({ bank_code: bank, account_number: account.trim() }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    }
    setBusy(null);
  }

  async function getQuote() {
    reset(true);
    const parsed = parseNgnInput(amount);
    if (!parsed) {
      setError("Type the naira amount, for example 50,000.");
      return;
    }
    setBusy("quote");
    await pause(500);
    try {
      setQuote({ ...demoQuote({ bank_code: bank, account_number: account.trim(), amount_ngn: parsed }), expires_at: new Date(Date.now() + 600_000).toISOString() });
      setProgress(0);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That didn't work.");
    }
    setBusy(null);
  }

  async function pay() {
    setBusy("pay");
    for (let i = 1; i < STEPS.length; i++) {
      await pause(1100);
      setProgress(i);
    }
    setBusy(null);
  }

  const done = progress === STEPS.length - 1;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
      <Card className="p-6 sm:p-8">
        <div className="flex items-center justify-between gap-3">
          <p className="text-lg font-semibold">Pay a Nigerian bank account</p>
          <Badge tone="warn">Sample data</Badge>
        </div>

        <div className="mt-6 grid gap-4 sm:grid-cols-2">
          <Field label="Bank">
            <Select
              value={bank}
              onChange={(e) => {
                setBank(e.target.value);
                reset();
              }}
            >
              {banks.map((b) => (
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
              value={account}
              onChange={(e) => {
                setAccount(e.target.value.replace(/\D/g, ""));
                reset();
              }}
              className="font-mono"
            />
          </Field>
        </div>
        <Button variant="secondary" className="mt-4" onClick={() => void checkName()} busy={busy === "name"} disabled={busy !== null}>
          Check the account name
        </Button>

        {resolved && (
          <div className="mt-4 flex items-center gap-2 rounded-2xl bg-ok-soft px-4 py-3 text-sm text-ok">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden />
            <span>
              Nomba&apos;s sandbox named <strong className="font-semibold">{resolved.account_name}</strong> for this account.
              <span className="mt-0.5 block text-xs opacity-80">{SANDBOX_NAME_NOTE}</span>
            </span>
          </div>
        )}

        <div className={cx("mt-8 border-t border-line pt-6 transition-opacity", !resolved && "pointer-events-none opacity-45")}>
          <Field label="Naira that should arrive" hint={`The demo takes ${ngn(DEMO_LIMITS.minNgn)} to ${ngn(DEMO_LIMITS.maxNgn)}.`}>
            <Input
              inputMode="decimal"
              value={amount}
              onChange={(e) => {
                setAmount(e.target.value);
                reset(true);
              }}
            />
          </Field>
          <Button className="mt-4" onClick={() => void getQuote()} busy={busy === "quote"} disabled={!resolved || busy !== null}>
            Get a quote
          </Button>
        </div>

        {error && (
          <div className="mt-4">
            <Notice tone="bad">{error}</Notice>
          </div>
        )}

        {quote && (
          <div className="mt-8 rounded-3xl border border-line bg-canvas/60 p-5">
            <div className="mb-2 flex items-center justify-between">
              <p className="font-semibold">Your quote</p>
              {!done && <Countdown until={quote.expires_at} />}
            </div>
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
            {!done && (
              <Button className="mt-5 w-full" size="lg" onClick={() => void pay()} busy={busy === "pay"} disabled={busy !== null}>
                <Play className="size-4" aria-hidden /> Simulate the payout
              </Button>
            )}
          </div>
        )}
      </Card>

      <div className="dot-grid relative overflow-hidden rounded-[var(--radius-card)] bg-ink p-6 text-white sm:p-8 lg:sticky lg:top-28">
        <div className="relative">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-white/60">What happens next</p>
          <ol className="mt-6 space-y-5">
            {STEPS.map((s, i) => {
              const state = progress >= i ? "done" : progress + 1 === i && busy === "pay" ? "active" : "todo";
              return (
                <li key={s.title} className="flex gap-4">
                  <span
                    className={cx(
                      "grid size-8 shrink-0 place-items-center rounded-full border text-xs font-semibold transition-colors",
                      state === "done" && "border-transparent bg-white text-ink",
                      state === "active" && "animate-pulse border-white/60 text-white",
                      state === "todo" && "border-white/20 text-white/50",
                    )}
                  >
                    {state === "done" ? <Check className="size-4" aria-hidden /> : i + 1}
                  </span>
                  <div className={cx("transition-opacity", state === "todo" && "opacity-55")}>
                    <p className="font-medium">{s.title}</p>
                    <p className="mt-0.5 text-sm text-white/60">{s.body}</p>
                  </div>
                </li>
              );
            })}
          </ol>

          {done && quote ? (
            <div className="mt-8 rounded-2xl bg-white p-5 text-ink">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Paid to bank (sample)</p>
              <p className="mt-2 text-3xl font-semibold tracking-tight">{ngn(quote.amount_ngn)}</p>
              <p className="mt-1 text-sm text-muted">
                to {quote.bank.account_name} · {quote.bank.name} {quote.bank.account_number}
              </p>
              <div className="mt-5 flex flex-wrap gap-2">
                <ButtonLink href="/receipt/sample" size="sm" arrow>
                  See a full receipt
                </ButtonLink>
                <Button variant="secondary" size="sm" onClick={() => reset(true)}>
                  <RotateCcw className="size-3.5" aria-hidden /> Try again
                </Button>
              </div>
            </div>
          ) : (
            <p className="mt-8 text-sm text-white/60">{quote ? "Simulate the payout to watch each step." : "Check a name and get a quote to start."}</p>
          )}
          <p className="mt-6 text-xs text-white/45">{SETTLEMENT_LABEL}. In the demo nothing is sent to a bank or written on-chain.</p>
        </div>
      </div>
    </div>
  );
}

function AgentDemo() {
  const [amount, setAmount] = useState("50000");
  const [response, setResponse] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [origin, setOrigin] = useState("");
  useEffect(() => setOrigin(window.location.origin), []);
  const path = `/api/demo/quote?bank_code=058&account_number=0123456789&amount_ngn=${encodeURIComponent(amount.replace(/,/g, ""))}`;
  const curl = `curl "${origin}${path}"`;

  async function run() {
    setBusy(true);
    try {
      const res = await fetch(path);
      setResponse(`HTTP ${res.status}\n${JSON.stringify(await res.json(), null, 2)}`);
    } catch {
      setResponse("The request didn't reach the demo endpoint.");
    }
    setBusy(false);
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <Card className="p-6 sm:p-8">
        <div className="flex items-center justify-between gap-3">
          <p className="text-lg font-semibold">Call the demo endpoint</p>
          <Badge tone="warn">Sample data</Badge>
        </div>
        <p className="mt-2 text-sm text-muted">The same JSON an agent gets. No key, no sign-up, no money.</p>
        <div className="mt-5 flex flex-wrap items-end gap-3">
          <div className="w-44">
            <Field label="amount_ngn">
              <Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" className="font-mono" />
            </Field>
          </div>
          <Button onClick={() => void run()} busy={busy}>
            <Play className="size-4" aria-hidden /> Run the request
          </Button>
        </div>
        <div className="mt-5 overflow-hidden rounded-2xl bg-ink text-white">
          <div className="flex items-center justify-between border-b border-white/10 px-4 py-2">
            <span className="font-mono text-xs text-white/50">GET</span>
            <span className="[&_button]:text-white/60 [&_button:hover]:bg-white/10 [&_button:hover]:text-white">
              <CopyButton value={curl} label="Copy the curl command" />
            </span>
          </div>
          <pre className="overflow-x-auto px-4 py-3 font-mono text-[0.8rem] leading-relaxed text-white/85">{curl}</pre>
          {response && <pre className="max-h-96 overflow-auto border-t border-white/10 px-4 py-3 font-mono text-[0.78rem] leading-relaxed text-teal">{response}</pre>}
        </div>
      </Card>

      <Card className="p-6 sm:p-8">
        <div className="grid size-11 place-items-center rounded-2xl bg-canvas">
          <Bot className="size-5" aria-hidden />
        </div>
        <p className="mt-5 text-lg font-semibold">Point your agent here</p>
        <ul className="mt-4 space-y-3 text-sm">
          <li>
            <Link href="/llms.txt" className="font-mono underline-offset-4 hover:underline">
              /llms.txt
            </Link>
            <span className="text-muted"> explains PayLine in plain text.</span>
          </li>
          <li>
            <Link href="/api/demo" className="font-mono underline-offset-4 hover:underline">
              /api/demo
            </Link>
            <span className="text-muted"> lists the banks, limits and endpoints.</span>
          </li>
          <li>
            <span className="font-mono">/api/demo/resolve</span>
            <span className="text-muted"> and </span>
            <span className="font-mono">/api/demo/quote</span>
            <span className="text-muted"> answer like the real API, marked sample.</span>
          </li>
        </ul>
        <div className="mt-6 border-t border-line pt-5 text-sm text-muted">
          On live testnet an agent pays over x402 with test USDC, up to ₦50,000 a payout and ₦100,000 a day, checked in code.
        </div>
        <ButtonLink href="/agents" variant="secondary" size="sm" className="mt-5">
          How agents pay <ArrowUpRight className="size-3.5" aria-hidden />
        </ButtonLink>
      </Card>
    </div>
  );
}

export function DemoClient() {
  const router = useRouter();

  return (
    <>
      <MarketingNav />
      <main>
        <section className="px-5 pb-6 pt-14 text-center sm:pt-20">
          <div className="mx-auto max-w-3xl">
            <Eyebrow>Demo · No sign-up · Stellar testnet only</Eyebrow>
            <h1 className="mt-5 text-[2.6rem] font-semibold leading-[1.04] tracking-[-0.035em] sm:text-6xl">
              Try PayLine. No sign-up.
            </h1>
            <p className="mx-auto mt-6 max-w-xl text-lg leading-relaxed text-muted">Walk through a payout as a person, call the endpoint as an agent, or open the whole dashboard with a sample company.</p>
            <div className="mt-8 flex flex-wrap justify-center gap-3">
              <a href="#people" className="inline-flex h-11 items-center gap-2 rounded-full bg-ink px-5 text-[0.95rem] font-medium text-white">
                <UserRound className="size-4" aria-hidden /> For people
              </a>
              <a href="#agents" className="inline-flex h-11 items-center gap-2 rounded-full border border-line-strong bg-card px-5 text-[0.95rem] font-medium">
                <Bot className="size-4" aria-hidden /> For agents
              </a>
              <button
                type="button"
                onClick={() => {
                  startSampleSession();
                  router.push("/app");
                }}
                className="inline-flex h-11 items-center gap-2 rounded-full border border-line-strong bg-card px-5 text-[0.95rem] font-medium"
              >
                <LayoutDashboard className="size-4" aria-hidden /> Sample dashboard
              </button>
            </div>
          </div>
        </section>

        <Section id="people" className="pt-12">
          <SectionIntro eyebrow="For people" title={<>Send naira, step by step</>} body="Account 0123456789 at any bank is ready to try. Change the amount and watch the quote." />
          <div className="mt-10">
            <PeopleDemo />
          </div>
        </Section>

        <Section id="agents" className="pt-0">
          <SectionIntro eyebrow="For agents" title={<>What an agent sees</>} body="Plain JSON over GET, open to any origin, with no key. Every response says sample: true." />
          <div className="mt-10">
            <AgentDemo />
          </div>
        </Section>

        <Section id="live" className="pt-0">
          <SectionIntro
            eyebrow="Live on testnet"
            title={<>Watch a real payout settle</>}
            body="The same x402 flow an agent uses, run for you by a demo wallet. Test USDC on Stellar testnet and a sandbox bank, so nothing real moves."
          />
          <p className="mt-4 text-sm text-muted">
            Judging the hackathon?{" "}
            <Link href="/judge" className="font-medium text-ink underline-offset-4 hover:underline">
              Run the security checks and see every testnet transaction
            </Link>
            .
          </p>
          <div className="mt-10">
            <LiveDemo />
          </div>
        </Section>

        <Section id="payroll" className="pt-0">
          <SectionIntro
            eyebrow="Live on testnet"
            title={<>Run a real payroll</>}
            body="A seeded team is paid in one Stellar transaction: every leg and every receipt, or nothing. No wallet needed; test USDC and a sandbox bank."
          />
          <div className="mt-10">
            <DemoPayroll />
          </div>
        </Section>

        <Section className="pt-0">
          <Card className="grid items-center gap-6 p-8 sm:grid-cols-[1fr_auto] lg:p-10">
            <div>
              <Eyebrow>Sample dashboard</Eyebrow>
              <p className="mt-3 text-2xl font-semibold tracking-tight">See payroll, payees, payslips and API keys for a sample company</p>
              <p className="mt-2 text-sm text-muted">It runs in your browser. Nothing touches the chain, and closing the tab clears it.</p>
            </div>
            <Button
              size="lg"
              arrow
              onClick={() => {
                startSampleSession();
                router.push("/app");
              }}
            >
              <FileCheck2 className="size-4" aria-hidden /> Open it
            </Button>
          </Card>
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
