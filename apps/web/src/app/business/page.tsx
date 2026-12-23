import type { Metadata } from "next";
import { Bot, FileText, Layers, Lock, PenLine, Timer, UserPlus, Users, Wallet } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { PayrollVisual } from "@/components/marketing/visuals";
import { CtaBand, FaqList, FeatureGrid, PageHero, Section, SectionIntro, SiteFooter, StepCards } from "@/components/marketing/blocks";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { ButtonLink } from "@/components/ui";

export const metadata: Metadata = { title: "PayLine for business: payroll in USDC and naira" };

const FAQ: [string, string][] = [
  ["Who decides where each person's pay goes?", "The payee. Not you, and not PayLine."],
  ["How many people can one signature pay?", "50 per transaction. Bigger teams sign once per 50."],
  ["Can I pay an AI agent?", "Yes. Its owner chooses where its pay goes."],
  ["What does a payslip show?", "Gross pay, naira received, both rates, the fee and the transaction."],
];

export default function BusinessPage() {
  return (
    <>
      <MarketingNav />
      <main>
        <PageHero
          eyebrow="Business"
          title={
            <>
              Payroll for your team and their agents
            </>
          }
          body="Pay people and AI agents from one USDC treasury, with one signature."
          actions={
            <>
              <ButtonLink href="/demo" size="lg" arrow>
                Try the demo
              </ButtonLink>
              <ButtonLink href="/sign-in" variant="secondary" size="lg">
                Run payroll
              </ButtonLink>
            </>
          }
          note="No wallet yet? Explore a sample company."
          photo={
            <HeroPhoto photo="payroll" position="50% center">
              <PhotoFact label="Payroll run" value="3 payees, 1 signature" detail="Every leg and every receipt in one transaction" />
            </HeroPhoto>
          }
          visual={<PayrollVisual />}
        />

        <Section>
          <SectionIntro eyebrow="How it works" title="From invite to payslip" />
          <div className="mt-12">
            <StepCards
              steps={[
                { icon: UserPlus, title: "Invite", body: "Add each payee by Stellar address, a person or an agent they own." },
                { icon: Wallet, title: "They choose", body: "Each owner accepts and signs their split and bank account." },
                { icon: Timer, title: "Preview", body: "Enter gross pay. Every naira leg gets a firm quote with a visible timer." },
                { icon: PenLine, title: "Sign once", body: "One signature per 50 payees pays every leg and writes every receipt." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <SectionIntro eyebrow="Built for payroll" title={<>What the contract guarantees</>} />
          <div className="mt-12">
            <FeatureGrid
              features={[
                { icon: Lock, title: "Owner-only destinations", body: "Only the payee can change where pay goes." },
                { icon: Layers, title: "All legs or none", body: "USDC and naira legs land in the same transaction as their receipts." },
                { icon: Bot, title: "Agents on the payroll", body: "Pay an agent like a person. It can't redirect its own pay." },
                { icon: FileText, title: "Payslips for everyone", body: "Each payee sees naira received, both rates, the gap and the fee." },
                { icon: Users, title: "One treasury", body: "Your balance and every run, with CSV export." },
                { icon: Timer, title: "Firm quotes", body: "Quotes hold for ten minutes." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <FaqList items={FAQ} body="What teams ask before their first run." />
        </Section>

        <Section className="pt-0">
          <CtaBand
            title={
              <>
                See a payroll run before you sign
              </>
            }
            body="Run a real testnet payroll in the demo."
            primary={{ href: "/demo", label: "Open the demo" }}
            secondary={{ href: "/sign-in", label: "Open dashboard" }}
          />
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
