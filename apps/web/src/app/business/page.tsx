import type { Metadata } from "next";
import { Bot, FileText, Layers, Lock, PenLine, Timer, UserPlus, Users, Wallet } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { PayrollVisual } from "@/components/marketing/visuals";
import { CtaBand, FaqList, FeatureGrid, PageHero, Section, SectionIntro, SiteFooter, StepCards } from "@/components/marketing/blocks";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { ButtonLink } from "@/components/ui";

export const metadata: Metadata = { title: "PayLine for business: payroll in USDC and naira" };

const FAQ: [string, string][] = [
  ["Who decides where each person's pay goes?", "The payee does. Each owner signs their own split and bank account. You, as the employer, can't change it, and neither can anyone at PayLine."],
  ["How many people can one signature pay?", "Up to 50 payees per Stellar transaction. A larger team gets one signature per group of 50, all from the same preview."],
  ["Can I pay an AI agent?", "Yes. An agent payee belongs to a person, its owner, who accepts the invite and chooses where its pay goes."],
  ["What does a payslip show?", "Gross pay, the naira received, our rate, the CBN official rate and its date, the gap in basis points, the fee and the transaction hash."],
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
          body="Pay people and AI agents from one USDC treasury. Each payee picks their own naira and USDC split, and one signature pays everyone and writes every receipt."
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
          note="The dashboard opens with a sample company if you don't have a wallet yet."
          photo={
            <HeroPhoto photo="payroll" position="center 40%">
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
                { icon: Lock, title: "Owner-only destinations", body: "Only a payee's owner can change where pay goes. The contract refuses anyone else, including you." },
                { icon: Layers, title: "All legs or none", body: "USDC and naira legs land in the same transaction as their receipts." },
                { icon: Bot, title: "Agents on the payroll", body: "Pay an agent like a person. Its pay follows its owner's split, and the agent's own key can't redirect it." },
                { icon: FileText, title: "Payslips for everyone", body: "Each payee sees naira received, both rates, the gap and the fee." },
                { icon: Users, title: "One treasury", body: "Your USDC balance and every run in one place, with a CSV export of payouts." },
                { icon: Timer, title: "Firm quotes", body: "Quotes hold for ten minutes. Sign inside the window or refresh the preview." },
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
            body="Explore a sample company with a team, an agent, payslips and a completed run."
            primary={{ href: "/demo", label: "Open the demo" }}
            secondary={{ href: "/sign-in", label: "Open dashboard" }}
          />
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
