import Link from "next/link";
import type { ReactNode } from "react";
import { ArrowUpRight, Bot, Building2, Code2, FileCheck2, KeyRound, Landmark, Layers, Lock, Plus, ReceiptText, ShieldCheck, UserRound, Webhook } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { CodeTabs } from "@/components/marketing/code-tabs";
import { AgentVisual, HeroVisual, PayoutVisual, PayrollVisual } from "@/components/marketing/visuals";
import { Logo } from "@/components/logo";
import { ButtonLink, Card, Eyebrow } from "@/components/ui";
import { SETTLEMENT_LABEL } from "@/lib/types";

const AUDIENCES = [
  { id: "personal", icon: UserRound, title: "Personal", body: "Paid in USDC? Send naira to any Nigerian bank account and see the rate before you commit." },
  { id: "business", icon: Building2, title: "Business", body: "Run payroll for people and agents in one signature, with each payee choosing their own split." },
  { id: "agents", icon: Bot, title: "Agents", body: "Let an AI agent pay a supplier over x402 or MCP, inside spending limits written in code." },
  { id: "developers", icon: Code2, title: "Developers", body: "A REST API with idempotent payouts, signed webhooks and a typed TypeScript SDK." },
];

const STACK = ["Soroban contract", "USDC", "SEP-10 sign-in", "SEP-38 quotes", "x402", "Model Context Protocol"];

const RULES = [
  { icon: Lock, title: "Only the owner moves the money", body: "A payee's destination changes only with the owner's own signature. No admin or agent path can redirect pay, and the contract refuses it." },
  { icon: Layers, title: "One transaction, every leg", body: "A payroll run pays every naira and USDC leg and writes every receipt in the same Stellar transaction. It all lands, or none of it does." },
  { icon: ReceiptText, title: "The fee is its own line", body: "Every quote shows our rate, the CBN official rate, the gap in basis points and the fee separately. Nothing is hidden in the rate." },
  { icon: ShieldCheck, title: "Limits live in code", body: "Per-payout caps and 24-hour totals for each wallet and bank account are checked by the server before money moves, never by a prompt." },
];

const FAQ = [
  ["Is this live money?", "Settlement runs on the live Stellar testnet with test USDC. The bank payout is a sandbox, so no real naira moves yet."],
  ["How is the naira rate set?", "From the CBN official rate less a published spread. Each receipt prints both rates, the gap in basis points and the date of the CBN figure."],
  ["What does Payline charge?", "A fee in USDC, shown as its own line on every quote and payslip. It is never folded into the exchange rate."],
  ["Can an employer change where my pay goes?", "No. Only you, as the payee's owner, can change your split or bank account, and you sign that change yourself."],
  ["How do agents pay without an account?", "Over x402: the agent's USDC payment is the authorisation. The server checks the caps and the bank account before it settles."],
  ["Can I check a receipt myself?", "Yes. Every receipt links the Stellar transaction, and Payline reads the contract's own record back and says whether it matches."],
];

function Section({ id, children, className = "" }: { id?: string; children: ReactNode; className?: string }) {
  return (
    <section id={id} className={`scroll-mt-28 px-5 py-20 sm:py-24 ${className}`}>
      <div className="mx-auto max-w-6xl">{children}</div>
    </section>
  );
}

function Split({ eyebrow, title, body, points, cta, visual, reverse }: { eyebrow: string; title: ReactNode; body: string; points: string[]; cta: ReactNode; visual: ReactNode; reverse?: boolean }) {
  return (
    <div className="grid items-center gap-12 lg:grid-cols-2 lg:gap-16">
      <div className={reverse ? "lg:order-2" : ""}>
        <Eyebrow>{eyebrow}</Eyebrow>
        <h2 className="mt-3 text-3xl font-semibold leading-[1.1] tracking-tight sm:text-[2.6rem]">{title}</h2>
        <p className="mt-4 max-w-lg text-lg leading-relaxed text-muted">{body}</p>
        <ul className="mt-6 space-y-3">
          {points.map((p) => (
            <li key={p} className="flex gap-3 text-[0.95rem]">
              <span className="bg-gradient-brand mt-2 size-1.5 shrink-0 rounded-full" />
              <span>{p}</span>
            </li>
          ))}
        </ul>
        <div className="mt-8">{cta}</div>
      </div>
      <div className={reverse ? "lg:order-1" : ""}>{visual}</div>
    </div>
  );
}

export default function Home() {
  return (
    <>
      <MarketingNav />
      <main>
        {/* Hero */}
        <section className="px-5 pb-16 pt-32 sm:pt-40">
          <div className="mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-[1.05fr_1fr]">
            <div>
              <span className="inline-flex items-center gap-2 rounded-full border border-line-strong bg-card px-3 py-1 text-xs font-medium">
                <span className="rounded-full bg-ink px-2 py-0.5 text-[0.65rem] font-semibold uppercase tracking-wider text-white">Built on Stellar</span>
                Live on testnet
              </span>
              <h1 className="mt-6 text-[2.7rem] font-semibold leading-[1.02] tracking-[-0.035em] sm:text-6xl lg:text-[4.4rem]">
                USDC in. <span className="text-gradient">Naira out.</span> Every rate on the record.
              </h1>
              <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted">
                Pay any Nigerian bank account from USDC on Stellar, from a dashboard, an API or an AI agent. Whoever owns a payee decides where the money goes, and every payout prints its rate against the CBN official rate.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <ButtonLink href="/sign-in" size="lg" arrow>
                  Open dashboard
                </ButtonLink>
                <ButtonLink href="#developers" variant="secondary" size="lg">
                  Read the API
                </ButtonLink>
              </div>
              <p className="mt-5 text-sm text-muted">No sign-up needed to look around: the dashboard opens with sample data.</p>
            </div>
            <HeroVisual />
          </div>
        </section>

        {/* Stack strip */}
        <div className="px-5">
          <Card className="mx-auto flex max-w-6xl flex-col items-center gap-5 px-6 py-6 sm:flex-row sm:justify-between">
            <p className="text-xs font-semibold uppercase tracking-[0.16em] text-muted">Built with</p>
            <ul className="flex flex-wrap justify-center gap-x-8 gap-y-3">
              {STACK.map((s) => (
                <li key={s} className="text-[0.95rem] font-medium text-ink/70">
                  {s}
                </li>
              ))}
            </ul>
          </Card>
        </div>

        {/* Four ways in */}
        <Section>
          <div className="max-w-2xl">
            <Eyebrow>One payout engine</Eyebrow>
            <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">Four ways in, one set of rules</h2>
            <p className="mt-4 text-lg text-muted">The same quotes, limits and receipts sit behind every door, whether a person clicks or a program calls.</p>
          </div>
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {AUDIENCES.map(({ id, icon: Icon, title, body }) => (
              <a key={id} href={`#${id}`} className="group">
                <Card className="flex h-full flex-col p-6 transition-transform group-hover:-translate-y-1">
                  <div className="grid size-11 place-items-center rounded-2xl bg-canvas">
                    <Icon className="size-5" aria-hidden />
                  </div>
                  <p className="mt-6 text-lg font-semibold">{title}</p>
                  <p className="mt-2 flex-1 text-sm leading-relaxed text-muted">{body}</p>
                  <span className="mt-6 inline-flex items-center gap-1 text-sm font-medium">
                    Learn more <ArrowUpRight className="size-4 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" aria-hidden />
                  </span>
                </Card>
              </a>
            ))}
          </div>
        </Section>

        <Section id="personal" className="pt-4">
          <Split
            eyebrow="Personal"
            title={
              <>
                Send naira home, <span className="text-gradient">see the rate first</span>
              </>
            }
            body="Type the bank and account number. The bank tells you whose account it is before any money moves, and the quote shows exactly what lands."
            points={["Name check with the bank before you pay", "Our rate next to the CBN official rate, with the gap in basis points", "If the bank transfer fails, your USDC comes back to your wallet"]}
            cta={
              <ButtonLink href="/sign-in" arrow>
                Send a payout
              </ButtonLink>
            }
            visual={<PayoutVisual />}
          />
        </Section>

        <Section id="business">
          <Split
            reverse
            eyebrow="Business"
            title={
              <>
                Payroll for people <span className="text-gradient">and their agents</span>
              </>
            }
            body="Invite your team by Stellar address. Each person picks their own naira and USDC split, and one signature pays everyone."
            points={["Firm quotes for every naira leg, with a timer you can see", "One signed transaction per 50 payees", "Payslips that show naira received, both rates, the gap and the fee"]}
            cta={
              <ButtonLink href="/sign-in" arrow>
                Run payroll
              </ButtonLink>
            }
            visual={<PayrollVisual />}
          />
        </Section>

        <Section id="agents">
          <Split
            eyebrow="Agents"
            title={
              <>
                Your AI agent can <span className="text-gradient">pay a bank account</span>
              </>
            }
            body="Agents connect over MCP or pay directly with x402. No account and no API key: the agent's USDC payment is the authorisation, and the server holds the limits."
            points={["Six MCP tools: list banks, check a name, quote, pay, follow the payout, read the receipt", "Caps per payment, per wallet and per bank account, checked before settling", "A wallet settles one payment at a time, so nothing pays twice"]}
            cta={
              <ButtonLink href="/receipt/sample" variant="secondary" arrow>
                See an agent receipt
              </ButtonLink>
            }
            visual={<AgentVisual />}
          />
        </Section>

        <Section id="developers">
          <Split
            reverse
            eyebrow="Developers"
            title={
              <>
                An API you can <span className="text-gradient">build a business on</span>
              </>
            }
            body="Quotes, payouts and receipts over REST, with webhooks in order and a typed SDK generated from the OpenAPI file."
            points={["Idempotent payouts: the same reference returns the same payout", "Signed webhooks, retried for 24 hours, in order per payout", "Test keys you create and revoke yourself"]}
            cta={
              <div className="flex flex-wrap gap-3">
                <ButtonLink href="/sign-in" arrow>
                  Get an API key
                </ButtonLink>
                <a href="https://github.com/Ritapossible/payline/blob/main/API.md" className="inline-flex h-11 items-center gap-1.5 rounded-full px-4 text-[0.95rem] font-medium hover:bg-ink/5">
                  API reference <ArrowUpRight className="size-4" aria-hidden />
                </a>
              </div>
            }
            visual={<CodeTabs />}
          />
        </Section>

        {/* Rules */}
        <Section>
          <Card className="overflow-hidden p-0">
            <div className="grid lg:grid-cols-[0.9fr_1.1fr]">
              <div className="dot-grid relative bg-ink p-8 text-white sm:p-12">
                <Eyebrow className="text-sand">Rules in code</Eyebrow>
                <h2 className="mt-3 text-3xl font-semibold leading-tight tracking-tight sm:text-4xl">
                  Trust that doesn&apos;t depend on <span className="text-gradient">trusting us</span>
                </h2>
                <p className="mt-4 text-white/70">The contract and the server enforce these. A receipt you can read yourself backs each one.</p>
                <Link href="/receipt/sample" className="mt-8 inline-flex items-center gap-2 rounded-full bg-white px-5 py-3 text-sm font-medium text-ink">
                  <FileCheck2 className="size-4" aria-hidden /> Open a sample receipt
                </Link>
              </div>
              <div className="grid sm:grid-cols-2">
                {RULES.map(({ icon: Icon, title, body }) => (
                  <div key={title} className="border-b border-line p-7 sm:[&:nth-child(odd)]:border-r">
                    <Icon className="size-5" aria-hidden />
                    <p className="mt-4 font-semibold">{title}</p>
                    <p className="mt-2 text-sm leading-relaxed text-muted">{body}</p>
                  </div>
                ))}
              </div>
            </div>
          </Card>
        </Section>

        {/* How it moves */}
        <Section className="pt-0">
          <div className="grid gap-4 md:grid-cols-4">
            {[
              { icon: KeyRound, step: "01", title: "Quote", body: "The bank confirms the account name; the quote fixes the rate for ten minutes." },
              { icon: Landmark, step: "02", title: "Fund", body: "USDC goes to the payout's own deposit address, or one payroll signature." },
              { icon: ReceiptText, step: "03", title: "Receipt", body: "The contract writes the receipt with both rates, the gap and the fee." },
              { icon: Webhook, step: "04", title: "Pay out", body: "Only after reading the receipt is the bank paid. Webhooks report each step." },
            ].map(({ icon: Icon, step, title, body }) => (
              <Card key={step} className="p-6">
                <div className="flex items-center justify-between">
                  <Icon className="size-5" aria-hidden />
                  <span className="font-mono text-xs text-faint">{step}</span>
                </div>
                <p className="mt-5 font-semibold">{title}</p>
                <p className="mt-1.5 text-sm leading-relaxed text-muted">{body}</p>
              </Card>
            ))}
          </div>
        </Section>

        {/* FAQ */}
        <Section id="faq" className="pt-4">
          <div className="grid gap-12 lg:grid-cols-[0.8fr_1.2fr]">
            <div>
              <Eyebrow>Questions</Eyebrow>
              <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">Good to know</h2>
              <p className="mt-4 text-muted">What people ask before their first payout.</p>
            </div>
            <div className="divide-y divide-line rounded-[var(--radius-card)] border border-line bg-card px-6 shadow-[var(--shadow-card)]">
              {FAQ.map(([q, a]) => (
                <details key={q} className="group py-5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-medium [&::-webkit-details-marker]:hidden">
                    {q}
                    <Plus className="size-4 shrink-0 transition-transform group-open:rotate-45" aria-hidden />
                  </summary>
                  <p className="mt-3 pr-8 text-sm leading-relaxed text-muted">{a}</p>
                </details>
              ))}
            </div>
          </div>
        </Section>

        {/* CTA */}
        <Section className="pt-0">
          <div className="dot-grid relative overflow-hidden rounded-[2.25rem] bg-ink px-8 py-16 text-center text-white sm:px-16">
            <div className="bg-gradient-brand absolute -top-32 left-1/2 size-96 -translate-x-1/2 rounded-full opacity-40 blur-3xl" />
            <div className="relative">
              <h2 className="mx-auto max-w-2xl text-3xl font-semibold tracking-tight sm:text-5xl">
                Pay your first bank account <span className="text-gradient">in a few minutes</span>
              </h2>
              <p className="mx-auto mt-4 max-w-lg text-white/70">Connect a Stellar testnet wallet, or look around with sample data first.</p>
              <div className="mt-8 flex flex-wrap justify-center gap-3">
                <Link href="/sign-in" className="inline-flex h-13 items-center rounded-full bg-white px-6 font-medium text-ink">
                  Open dashboard
                </Link>
                <Link href="/receipt/sample" className="inline-flex h-13 items-center rounded-full border border-white/25 px-6 font-medium text-white hover:bg-white/10">
                  See a receipt
                </Link>
              </div>
            </div>
          </div>
        </Section>
      </main>

      <footer className="border-t border-line px-5 pt-14">
        <div className="mx-auto grid max-w-6xl gap-10 pb-12 sm:grid-cols-[1.4fr_1fr_1fr]">
          <div>
            <Logo />
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-muted">USDC to naira payouts on Stellar, for people, businesses, agents and developers.</p>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Product</p>
            <ul className="mt-4 space-y-2.5 text-sm">
              {AUDIENCES.map((a) => (
                <li key={a.id}>
                  <a href={`#${a.id}`} className="hover:underline">
                    {a.title}
                  </a>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-muted">Build</p>
            <ul className="mt-4 space-y-2.5 text-sm">
              <li>
                <a href="https://github.com/Ritapossible/payline" className="hover:underline">
                  GitHub
                </a>
              </li>
              <li>
                <a href="https://github.com/Ritapossible/payline/blob/main/API.md" className="hover:underline">
                  API reference
                </a>
              </li>
              <li>
                <Link href="/receipt/sample" className="hover:underline">
                  Sample receipt
                </Link>
              </li>
              <li>
                <Link href="/sign-in" className="hover:underline">
                  Dashboard
                </Link>
              </li>
            </ul>
          </div>
        </div>
        <div className="mx-auto flex max-w-6xl flex-col gap-2 border-t border-line py-6 text-xs text-muted sm:flex-row sm:justify-between">
          <span>© 2026 Payline. Built for Stellar Hacks.</span>
          <span>{SETTLEMENT_LABEL}</span>
        </div>
      </footer>
    </>
  );
}
