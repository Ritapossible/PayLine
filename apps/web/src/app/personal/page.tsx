import type { Metadata } from "next";
import { BadgeCheck, Banknote, FileCheck2, Landmark, RotateCcw, Scale, SearchCheck, Timer, Wallet } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { PayoutVisual } from "@/components/marketing/visuals";
import { CtaBand, FaqList, FeatureGrid, PageHero, Section, SectionIntro, SiteFooter, StepCards } from "@/components/marketing/blocks";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { ButtonLink } from "@/components/ui";

export const metadata: Metadata = { title: "PayLine for people: USDC to any Nigerian bank account" };

const FAQ: [string, string][] = [
  ["Do I need a bank account abroad?", "No. You need USDC in a Stellar wallet. PayLine pays the naira into the Nigerian bank account you choose."],
  ["How do I know the account is right?", "The bank tells you the account name before you get a quote. If the name is wrong, you stop there and nothing moves."],
  ["What if the bank transfer fails?", "Your USDC comes back to your wallet, and the receipt shows the refund."],
  ["Is this live money?", "Not yet. Settlement runs on the live Stellar testnet with test USDC, and the bank payout is a sandbox."],
];

export default function PersonalPage() {
  return (
    <>
      <MarketingNav />
      <main>
        <PageHero
          eyebrow="Personal"
          title={
            <>
              Send naira home and see the rate first
            </>
          }
          body="Paid in USDC? Pay any Nigerian bank account from your Stellar wallet. You see the account name, our rate, the CBN official rate and the fee before a single unit moves."
          actions={
            <>
              <ButtonLink href="/demo" size="lg" arrow>
                Try a payout
              </ButtonLink>
              <ButtonLink href="/sign-in" variant="secondary" size="lg">
                Open dashboard
              </ButtonLink>
            </>
          }
          note="The demo needs no sign-up and moves no money."
          photo={
            <HeroPhoto photo="phone" position="55% center">
              <PhotoFact label="Arrived" value="₦82,500.00" detail="To Zenith Bank, from USDC on Stellar" />
            </HeroPhoto>
          }
          visual={<PayoutVisual />}
        />

        <Section>
          <SectionIntro eyebrow="How it works" title="How a payout works" body="The same steps for ₦5,000 or ₦500,000." />
          <div className="mt-12">
            <StepCards
              steps={[
                { icon: SearchCheck, title: "Check the name", body: "Pick the bank and type the account number. The bank tells you whose account it is." },
                { icon: Timer, title: "Get a quote", body: "Type the naira that should arrive. The quote holds its rate for ten minutes." },
                { icon: Wallet, title: "Send USDC", body: "Your wallet sends the exact total to the payout's own deposit address." },
                { icon: Landmark, title: "Naira lands", body: "The contract writes the receipt, then the bank is paid. You can follow each step." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <SectionIntro eyebrow="Why PayLine" title={<>What every quote shows</>} />
          <div className="mt-12">
            <FeatureGrid
              features={[
                { icon: Scale, title: "Our rate next to CBN's", body: "Every quote prints the CBN official rate, its date and the gap in basis points." },
                { icon: Banknote, title: "The fee on its own line", body: "0.5% in USDC, shown separately. It is never folded into the exchange rate." },
                { icon: BadgeCheck, title: "Name check first", body: "You see the account holder's name from the bank before you commit." },
                { icon: RotateCcw, title: "Refund if the bank fails", body: "If the transfer can't go through, your USDC goes back to your wallet." },
                { icon: FileCheck2, title: "A receipt you can check", body: "The receipt is written on Stellar. Anyone with the link can compare it to the contract." },
                { icon: Timer, title: "No surprise totals", body: "The total you send is fixed in the quote, down to the last of USDC's 7 decimals." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <FaqList items={FAQ} />
        </Section>

        <Section className="pt-0">
          <CtaBand
            title={
              <>
                Try a payout without signing up
              </>
            }
            body="The demo walks the whole flow with sample data: name check, quote, payout and receipt."
            primary={{ href: "/demo", label: "Open the demo" }}
            secondary={{ href: "/receipt/sample", label: "See a receipt" }}
          />
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
