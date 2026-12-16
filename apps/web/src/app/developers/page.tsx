import type { Metadata } from "next";
import { BookOpen, Braces, Fingerprint, KeyRound, ListOrdered, Repeat, RotateCcw, ShieldCheck, Webhook } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { CodeTabs } from "@/components/marketing/code-tabs";
import { CtaBand, FaqList, FeatureGrid, PageHero, Section, SectionIntro, SiteFooter, StepCards } from "@/components/marketing/blocks";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { ButtonLink, Card, Eyebrow } from "@/components/ui";

export const metadata: Metadata = { title: "PayLine for developers: naira payouts over REST" };

const EVENTS = ["payout.settled", "payout.paid", "payout.refunded", "payout.expired", "payout.needs_support", "payroll_run.settled"];

const FAQ: [string, string][] = [
  ["How do I get a key?", "Sign in with a Stellar testnet wallet and create one on the Developers page. Test keys start with pl_test_ and you can revoke them yourself."],
  ["What happens if I send the same request twice?", "Payouts are idempotent: the same reference returns the same payout, never a second one."],
  ["How do I verify a webhook?", "Each delivery carries a Payline-Signature header with a timestamp and an HMAC of the body. The SDK checks both for you."],
  ["Is there a TypeScript SDK?", "Yes, generated from the OpenAPI file and typed end to end. It lives in the repo under packages/sdk and isn't on npm yet."],
];

export default function DevelopersPage() {
  return (
    <>
      <MarketingNav />
      <main>
        <PageHero
          eyebrow="Developers"
          title={
            <>
              Naira payouts in a few API calls
            </>
          }
          body="Quotes, payouts and receipts over REST, signed webhooks in order, and a typed SDK generated from the OpenAPI file. Build naira payouts into your product without building bank rails."
          actions={
            <>
              <ButtonLink href="/sign-in" size="lg" arrow>
                Get an API key
              </ButtonLink>
              <ButtonLink href="https://github.com/Ritapossible/payline/blob/main/API.md" variant="secondary" size="lg">
                API reference
              </ButtonLink>
            </>
          }
          note="Testnet keys only. No real money moves."
          photo={
            <HeroPhoto photo="developer" position="center 30%">
              <PhotoFact label="Webhook" value="payout.paid" detail="Signed, in order, retried for 24 hours" />
            </HeroPhoto>
          }
          visual={<CodeTabs />}
        />

        <Section>
          <SectionIntro eyebrow="How it works" title="Three calls to pay a bank account" />
          <div className="mt-12">
            <StepCards
              steps={[
                { icon: Fingerprint, title: "Check the account", body: "POST a bank code and account number; get the holder's name from the bank." },
                { icon: Braces, title: "Quote", body: "POST the naira amount; get the USDC total, both rates, the gap and the fee." },
                { icon: Repeat, title: "Pay out", body: "POST the quote with your reference; fund the deposit address and follow the webhooks." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <SectionIntro eyebrow="Built to integrate" title={<>What the API handles</>} />
          <div className="mt-12">
            <FeatureGrid
              features={[
                { icon: Repeat, title: "Idempotent payouts", body: "Send the same reference again and you get the same payout back." },
                { icon: Webhook, title: "Signed webhooks", body: "HMAC-signed, retried for 24 hours, and delivered in order for each payout." },
                { icon: KeyRound, title: "Self-serve keys", body: "Create and revoke test keys yourself. The secret is shown once." },
                { icon: BookOpen, title: "OpenAPI first", body: "One OpenAPI file drives the docs, the server types and the SDK." },
                { icon: RotateCcw, title: "Refunds built in", body: "If the bank transfer fails, the USDC goes back and you get payout.refunded." },
                { icon: ShieldCheck, title: "Receipts you can verify", body: "Each receipt is read back from the Stellar contract and compared." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <Card className="grid gap-8 p-8 lg:grid-cols-[0.8fr_1.2fr] lg:p-10">
            <div>
              <Eyebrow>Webhook events</Eyebrow>
              <p className="mt-3 text-2xl font-semibold tracking-tight">Know the moment the bank is paid</p>
              <p className="mt-3 text-sm leading-relaxed text-muted">Subscribe an https endpoint to the events you need from the Developers page.</p>
            </div>
            <ul className="flex flex-wrap content-start gap-2">
              {EVENTS.map((e) => (
                <li key={e} className="inline-flex items-center gap-2 rounded-full border border-line bg-canvas px-3.5 py-2 font-mono text-sm">
                  <ListOrdered className="size-3.5 text-muted" aria-hidden />
                  {e}
                </li>
              ))}
            </ul>
          </Card>
        </Section>

        <Section className="pt-0">
          <FaqList items={FAQ} body="What developers ask before they integrate." />
        </Section>

        <Section className="pt-0">
          <CtaBand
            title={
              <>
                See the response before you sign in
              </>
            }
            body="The demo endpoint returns sample quotes as JSON, so you can see the response before you sign in."
            primary={{ href: "/demo#agents", label: "Open the demo" }}
            secondary={{ href: "/sign-in", label: "Get an API key" }}
          />
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
