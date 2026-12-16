import type { Metadata } from "next";
import { Ban, Bot, Braces, Coins, FileCheck2, Gauge, Plug, Search, ShieldCheck } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { AgentVisual } from "@/components/marketing/visuals";
import { CtaBand, FaqList, FeatureGrid, PageHero, Section, SectionIntro, SiteFooter, StepCards } from "@/components/marketing/blocks";
import { HeroPhoto, PhotoFact } from "@/components/marketing/photo";
import { ButtonLink, Card, Eyebrow } from "@/components/ui";

export const metadata: Metadata = { title: "PayLine for agents: pay a Nigerian bank account over x402 or MCP" };

const TOOLS: [string, string][] = [
  ["list_banks", "Banks PayLine can pay"],
  ["resolve_bank_account", "The account holder's name, from the bank"],
  ["quote_naira_payout", "USDC needed for an amount of naira, with both rates and the fee"],
  ["create_payout", "Start a payout that the agent pays over x402"],
  ["get_payout", "Follow a payout to the bank"],
  ["get_receipt", "The rate receipt, read back from the contract"],
];

const FAQ: [string, string][] = [
  ["Does my agent need an account or an API key?", "No. Over x402 the agent's USDC payment is the authorisation. The server checks the limits and the bank account before it settles."],
  ["How are limits enforced?", "In code on the server: a cap per payout and 24-hour totals per wallet and per bank account. A prompt can't change them."],
  ["Can an agent pay twice by mistake?", "A wallet settles one payment at a time, and the same reference returns the same payout instead of a second one."],
  ["Can my agent try it without paying?", "Yes. GET /api/demo/quote on this site returns a sample quote as JSON, with no key and no money."],
];

export default function AgentsPage() {
  return (
    <>
      <MarketingNav />
      <main>
        <PageHero
          eyebrow="Agents"
          title={
            <>
              Your AI agent can pay a bank account
            </>
          }
          body="Agents connect over MCP or pay directly with x402. No sign-up and no API key: the agent's USDC payment authorises the payout, and the server holds the spending limits."
          actions={
            <>
              <ButtonLink href="/demo#agents" size="lg" arrow>
                Try the agent demo
              </ButtonLink>
              <ButtonLink href="/llms.txt" variant="secondary" size="lg">
                llms.txt
              </ButtonLink>
            </>
          }
          note="Point your agent at /llms.txt to read how PayLine works."
          photo={
            <HeroPhoto photo="market" position="center">
              <PhotoFact label="Agent payout" value="₦50,000.00" detail="Paid to a supplier over x402, receipt on Stellar" />
            </HeroPhoto>
          }
          visual={<AgentVisual />}
        />

        <Section>
          <SectionIntro eyebrow="How it works" title="How an agent pays" />
          <div className="mt-12">
            <StepCards
              steps={[
                { icon: Search, title: "Check and quote", body: "The agent checks the account name and gets the USDC price, with no key." },
                { icon: Coins, title: "Get a 402", body: "Asking for the payout returns 402 Payment Required with the exact amount." },
                { icon: ShieldCheck, title: "Pay and retry", body: "The agent signs the USDC payment and retries. Limits are checked before settling." },
                { icon: FileCheck2, title: "Receipt", body: "The contract writes the receipt, the bank is paid, and anyone can read the receipt." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <div className="grid gap-4 lg:grid-cols-[0.9fr_1.1fr]">
            <Card className="p-8">
              <Eyebrow>MCP server</Eyebrow>
              <p className="mt-3 text-2xl font-semibold tracking-tight">Six tools, no more</p>
              <p className="mt-3 text-sm leading-relaxed text-muted">Works with Claude Desktop and any MCP client, over streamable HTTP or stdio.</p>
              <pre className="mt-6 overflow-x-auto rounded-2xl bg-ink p-4 font-mono text-[0.78rem] leading-relaxed text-white/85">{`{ "mcpServers": { "payline": {
  "command": "pnpm",
  "args": ["--silent", "--dir", "/path/to/payline", "mcp:stdio"],
  "env": { "PAYLINE_API_URL": "http://localhost:8788" }
} } }`}</pre>
            </Card>
            <Card className="divide-y divide-line/70 p-0">
              {TOOLS.map(([name, body]) => (
                <div key={name} className="flex items-center gap-4 px-6 py-4">
                  <Braces className="size-4 shrink-0 text-muted" aria-hidden />
                  <div>
                    <p className="font-mono text-sm">{name}</p>
                    <p className="text-sm text-muted">{body}</p>
                  </div>
                </div>
              ))}
            </Card>
          </div>
        </Section>

        <Section className="pt-0">
          <SectionIntro eyebrow="Limits in code" title={<>Limits, enforced in code</>} />
          <div className="mt-12">
            <FeatureGrid
              features={[
                { icon: Gauge, title: "Per-payout cap", body: "A ceiling on each payout, checked by the server before the agent's payment settles." },
                { icon: Ban, title: "24-hour totals", body: "Daily totals per wallet and per bank account, so one agent can't drain a budget." },
                { icon: Bot, title: "One payment at a time", body: "A wallet settles one payment at a time, so nothing pays twice." },
                { icon: Plug, title: "No keys to leak", body: "x402 needs no API key. The payment itself is the authorisation." },
                { icon: FileCheck2, title: "Public receipts", body: "Every agent payout has a receipt page anyone can open and check." },
                { icon: ShieldCheck, title: "No AI in the money path", body: "Amounts, quotes and caps are plain code with integer maths." },
              ]}
            />
          </div>
        </Section>

        <Section className="pt-0">
          <FaqList items={FAQ} body="What builders ask before they give an agent a wallet." />
        </Section>

        <Section className="pt-0">
          <CtaBand
            title={
              <>
                Let your agent try it with no money
              </>
            }
            body="The demo endpoint returns sample quotes as JSON, with no key and no money."
            primary={{ href: "/demo#agents", label: "Open the agent demo" }}
            secondary={{ href: "/receipt/sample", label: "See an agent receipt" }}
          />
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
