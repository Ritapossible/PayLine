import Link from "next/link";
import { ArrowUpRight, Bot, Building2, Code2, FileCheck2, KeyRound, Landmark, Layers, Lock, ReceiptText, ShieldCheck, UserRound, Webhook } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { CodeTabs } from "@/components/marketing/code-tabs";
import { AgentVisual, HeroVisual, PayoutVisual, PayrollVisual } from "@/components/marketing/visuals";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { BuiltWith } from "@/components/marketing/stack";
import { CtaBand, FaqList, Section, SiteFooter, Split } from "@/components/marketing/blocks";
import { ButtonLink, Card, Eyebrow } from "@/components/ui";

const AUDIENCES = [
  { id: "personal", icon: UserRound, title: "Personal", body: "Paid in USDC? Send naira to any Nigerian bank." },
  { id: "business", icon: Building2, title: "Business", body: "Pay your team and agents with one signature." },
  { id: "agents", icon: Bot, title: "Agents", body: "Let an AI agent pay over x402 or MCP, within set limits." },
  { id: "developers", icon: Code2, title: "Developers", body: "A REST API with idempotent payouts, signed webhooks and a typed TypeScript SDK." },
];

const RULES = [
  { icon: Lock, title: "Only the owner moves the money", body: "Only the payee can change where their pay goes." },
  { icon: Layers, title: "One transaction, every leg", body: "Everyone is paid in one transaction, or no one is." },
  { icon: ReceiptText, title: "The fee is its own line", body: "Every quote shows our rate, the CBN rate and the fee." },
  { icon: ShieldCheck, title: "Limits live in code", body: "Payout and daily caps are checked in code, not by a prompt." },
];

const FAQ: [string, string][] = [
  ["Is this live money?", "Not yet. It runs on Stellar testnet with a sandbox bank."],
  ["How is the naira rate set?", "The CBN official rate less a published spread."],
  ["What does PayLine charge?", "A USDC fee, always on its own line."],
  ["Can an employer change where my pay goes?", "No. Only you can change it."],
  ["How do agents pay without an account?", "Over x402. Its payment is the authorisation."],
  ["Can I check a receipt myself?", "Yes. Every receipt links its Stellar transaction."],
];

export default function Home() {
  return (
    <>
      <MarketingNav />
      <main>
        {/* Hero */}
        <section className="px-5 pb-16 pt-14 sm:pt-20">
          <div className="mx-auto grid max-w-6xl items-center gap-14 lg:grid-cols-[1.05fr_1fr]">
            <div>
              <Eyebrow>For people, businesses and AI agents paying Nigeria</Eyebrow>
              <h1 className="mt-5 text-[2.7rem] font-semibold leading-[1.02] tracking-[-0.035em] sm:text-6xl lg:text-[4.4rem]">
                USDC in. <span className="text-gradient">Naira out.</span> Every rate on the record.
              </h1>
              <p className="mt-6 max-w-xl text-lg leading-relaxed text-muted">
                Pay any Nigerian bank account from USDC on Stellar. From a dashboard, an API or an AI agent.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-3">
                <ButtonLink href="/sign-in" size="lg" arrow>
                  Open dashboard
                </ButtonLink>
                <ButtonLink href="/demo" variant="secondary" size="lg">
                  Try the demo
                </ButtonLink>
              </div>
              <p className="mt-5 text-sm text-muted">No sign-up needed. The demo pays for real on Stellar testnet.</p>
            </div>
            <HeroVisual />
          </div>
        </section>

        <div className="px-5 pb-16">
          <HeroPhoto photo="team" position="30% center">
            <PhotoFact label="Paid to bank" value="₦250,000.00" detail="Receipt written on Stellar, then the bank was paid" />
          </HeroPhoto>
        </div>

        {/* Stack strip */}
        <div className="px-5">
          <BuiltWith />
        </div>

        {/* Four ways in */}
        <Section>
          <div className="max-w-2xl">
            <Eyebrow>One payout engine</Eyebrow>
            <h2 className="mt-3 text-3xl font-semibold tracking-tight sm:text-[2.6rem]">Four ways in, one set of rules</h2>
            <p className="mt-4 text-lg text-muted">Same quotes, limits and receipts for everyone.</p>
          </div>
          <div className="mt-12 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {AUDIENCES.map(({ id, icon: Icon, title, body }) => (
              <Link key={id} href={`/${id}`} className="group">
                <Card className="flex h-full flex-col p-6 transition-colors group-hover:border-line-strong">
                  <div className="grid size-11 place-items-center rounded-xl bg-canvas">
                    <Icon className="size-5" aria-hidden />
                  </div>
                  <p className="mt-6 text-lg font-semibold">{title}</p>
                  <p className="mt-2 flex-1 text-sm leading-relaxed text-muted">{body}</p>
                  <span className="mt-6 inline-flex items-center gap-1 text-sm font-medium">
                    Learn more <ArrowUpRight className="size-4 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" aria-hidden />
                  </span>
                </Card>
              </Link>
            ))}
          </div>
        </Section>

        <Section id="personal" className="pt-4">
          <Split
            eyebrow="Personal"
            title={
              <>
                Send naira home, see the rate first
              </>
            }
            body="Enter a bank account. See the name and exact amount first."
            points={["Name check with the bank before you pay", "Our rate next to the CBN official rate, with the gap in basis points", "If the bank transfer fails, your USDC comes back to your wallet"]}
            cta={
              <div className="flex flex-wrap gap-3">
                <ButtonLink href="/sign-in" arrow>
                  Send a payout
                </ButtonLink>
                <ButtonLink href="/personal" variant="secondary">
                  More for personal
                </ButtonLink>
              </div>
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
                Payroll for people and their agents
              </>
            }
            body="Invite your team. One signature pays everyone."
            points={["Firm quotes for every naira leg, with a timer you can see", "One signed transaction per 50 payees", "Payslips that show naira received, both rates, the gap and the fee"]}
            cta={
              <div className="flex flex-wrap gap-3">
                <ButtonLink href="/sign-in" arrow>
                  Run payroll
                </ButtonLink>
                <ButtonLink href="/business" variant="secondary">
                  More for business
                </ButtonLink>
              </div>
            }
            visual={<PayrollVisual />}
          />
        </Section>

        <Section id="agents">
          <Split
            eyebrow="Agents"
            title={
              <>
                Your AI agent can pay a bank account
              </>
            }
            body="Agents pay over x402 or MCP. No account, no API key."
            points={["Six MCP tools, from name check to receipt", "Spending caps checked before settling", "A wallet settles one payment at a time, so nothing pays twice"]}
            cta={
              <div className="flex flex-wrap gap-3">
                <ButtonLink href="/receipt/sample" variant="secondary" arrow>
                  See an agent receipt
                </ButtonLink>
                <ButtonLink href="/agents" variant="secondary">
                  More for agents
                </ButtonLink>
              </div>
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
                Payouts over REST
              </>
            }
            body="A REST API, webhooks and a typed SDK."
            points={["Idempotent payouts: the same reference returns the same payout", "Signed webhooks, retried for 24 hours, in order per payout", "Test keys you create and revoke yourself"]}
            cta={
              <div className="flex flex-wrap gap-3">
                <ButtonLink href="/sign-in" arrow>
                  Get an API key
                </ButtonLink>
                <ButtonLink href="/developers" variant="secondary">
                  More for developers
                </ButtonLink>
              </div>
            }
            visual={<CodeTabs />}
          />
        </Section>

        {/* Rules */}
        <Section>
          <Card className="overflow-hidden p-0">
            <div className="grid lg:grid-cols-[0.9fr_1.1fr]">
              <div className="relative bg-ink p-8 text-white sm:p-12">
                <Eyebrow className="text-sand">Rules in code</Eyebrow>
                <h2 className="mt-3 text-3xl font-semibold leading-tight tracking-tight sm:text-4xl">
                  Rules the contract enforces
                </h2>
                <p className="mt-4 text-white/70">Enforced by code, with receipts you can check.</p>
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
              { icon: Webhook, step: "04", title: "Pay out", body: "The bank is paid after the receipt is written." },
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
          <FaqList items={FAQ} />
        </Section>

        {/* CTA */}
        <Section className="pt-0">
          <CtaBand
            title={
              <>
                Pay your first bank account in a few minutes
              </>
            }
            body="Try the live demo, no sign-up needed."
            primary={{ href: "/demo", label: "Try the demo" }}
            secondary={{ href: "/sign-in", label: "Open dashboard" }}
          />
        </Section>
      </main>

      <SiteFooter />
    </>
  );
}
