"use client";

import Link from "next/link";
import { ArrowUpRight, Droplets, Lock, Send, UserPlus, WalletCards } from "lucide-react";
import { ErrorPanel, formatDate, LoadingCard, RefreshNote, SectionTitle, SettlementLine, TreasuryNotReady, TxLink, useEmployer } from "@/components/app/common";
import { BalancesCard } from "@/components/app/balances";
import { WalletHero } from "@/components/app/wallet-hero";
import { ReceivedInvites } from "@/components/app/received-invites";
import { FaucetCard } from "@/components/app/faucet";
import { ButtonLink, Card, CopyButton, EmptyState, Mono, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { isForbidden } from "@/lib/source";
import { ngn, shortAddress, usdc } from "@/lib/money";
import type { Me, Payee, Payout, PayoutSummary, PayrollRun, Treasury } from "@/lib/types";

const PAGE = 100;

export default function Overview() {
  const data = useData(async (s) => {
    const [me, page, payees, summary] = await Promise.all([s.me(), s.payouts({ limit: PAGE }), s.payees(), s.payoutSummary()]);
    return { me, payouts: page.data, summary, payees };
  });
  const employer = useEmployer();
  // Payroll runs belong to the employer; the API refuses them to everyone else.
  const runs = useData((s) => s.payrollRuns().catch((e: unknown) => (isForbidden(e) ? null : Promise.reject(e))));

  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (employer.error) return <ErrorPanel error={employer.error} retry={employer.reload} />;
  if (!data.data || !employer.data) return <LoadingCard rows={6} />;
  const { treasury } = employer.data;
  if (!treasury) return data.data.me.organization.kind === "business" ? <BusinessOverview {...data.data} /> : <PayeeOverview {...data.data} />;
  return <EmployerOverview {...data.data} treasury={treasury} runs={runs.data ?? []} runsError={runs.error} refreshError={data.refreshError} />;
}

/** Counted by the API over every payout, not just the page shown below. */
function PaidCard({ summary, runs = [] }: { summary: PayoutSummary; runs?: PayrollRun[] }) {
  const { paid } = summary;
  // Payroll naira counts once a run has completed: every naira leg reached its bank.
  const done = runs.filter((r) => r.status === "completed");
  const kobo = (v: string) => {
    const [whole = "0", frac = ""] = v.split(".");
    return BigInt(whole || "0") * 100n + BigInt((frac + "00").slice(0, 2));
  };
  const payrollKobo = done.reduce((t, r) => t + kobo(r.totals.amount_ngn), 0n);
  const total = (kobo(paid.amount_ngn) + payrollKobo).toString();
  const amount = `${total.slice(0, -2) || "0"}.${total.slice(-2).padStart(2, "0")}`;
  return (
    <Card className="p-4 sm:p-5">
      <p className="text-sm font-medium text-muted">Paid to banks</p>
      <p className="tabular mt-2 text-lg font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-2xl">{ngn(amount)}</p>
      <p className="mt-1 text-sm text-muted">
        {paid.count} {paid.count === 1 ? "payout" : "payouts"}
        {done.length > 0 && ` · ${done.length} payroll ${done.length === 1 ? "run" : "runs"}`}
      </p>
    </Card>
  );
}

function RecentPayouts({ payouts }: { payouts: Payout[] }) {
  return (
    <div>
      <SectionTitle
        action={
          <Link href="/app/payouts" className="text-sm font-medium hover:underline">
            All payouts
          </Link>
        }
      >
        Recent payouts
      </SectionTitle>
      <Card className="overflow-hidden">
        {payouts.length === 0 ? (
          <EmptyState icon={<Send className="size-5" />} title="No payouts yet" action={<ButtonLink href="/app/payouts/new">New payout</ButtonLink>}>
            Pay a bank account from USDC and it shows up here.
          </EmptyState>
        ) : (
          <Table head={["Reference", "Status", "Naira", "Created"]}>
            {payouts.slice(0, 5).map((p) => (
              <tr key={p.id} className="hover:bg-canvas/60">
                <td className="px-5 py-3.5">
                  <Link href={`/app/payouts/${p.id}`} className="font-medium hover:underline">
                    {p.reference}
                  </Link>
                  {p.x402 && <span className="ml-2 rounded-full bg-ink px-2 py-0.5 text-[0.65rem] font-medium text-white">Agent</span>}
                </td>
                <td className="px-5 py-3.5">
                  <StatusBadge status={p.status} />
                </td>
                <td className="tabular px-5 py-3.5 font-medium">{ngn(p.amount_ngn)}</td>
                <td className="px-5 py-3.5 text-right text-muted">{formatDate(p.created_at)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <SettlementLine className="mt-2" />
    </div>
  );
}

/**
 * A business that doesn't run a payroll contract yet: its wallet, its team
 * (invited by email) and its single payouts. Payroll needs a payroll contract
 * for the business, which the testnet pilot sets up on request.
 */
function BusinessOverview({ me, payouts, summary }: { me: Me; payouts: Payout[]; summary: PayoutSummary; payees: Payee[] }) {
  const { account } = useSession();
  const invites = useData((s) => s.emailInvites());
  const team = invites.data ?? [];
  const ready = team.filter((i) => i.state === "ready").length;
  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow={me.organization.name}
        title="Overview"
        description="Your business wallet, your team and your payouts."
        actions={
          <>
            <ButtonLink href="/app/payees" variant="secondary">
              Invite by email
            </ButtonLink>
            <ButtonLink href="/app/payouts/new" arrow>
              New payout
            </ButtonLink>
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
        <WalletHero title="Business wallet" />
        <div className="grid grid-cols-2 gap-4">
          <PaidCard summary={summary} />
          <Link href="/app/payees" className="group">
            <Card className="flex h-full flex-col justify-between p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <p className="text-sm font-medium text-muted">Team</p>
              <p className="tabular mt-2 text-lg font-semibold tracking-tight sm:text-2xl">{team.length}</p>
              <p className="mt-1 text-sm text-muted">{ready > 0 ? `${ready} ready to add` : "invited by email"}</p>
            </Card>
          </Link>
          <Link href="/app/payouts/new" className="group">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <Send className="size-5" aria-hidden />
              <span className="text-sm font-medium">Pay a bank account</span>
            </Card>
          </Link>
          <Link href="/app/payees" className="group">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <UserPlus className="size-5" aria-hidden />
              <span className="text-sm font-medium">Invite by email</span>
            </Card>
          </Link>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="p-4 sm:p-5">
          <p className="flex items-center gap-2 text-sm font-medium text-muted">
            <WalletCards className="size-3.5" aria-hidden /> Payroll
          </p>
          <p className="mt-2 text-sm text-muted">Payroll runs from a payroll contract made for your business. On testnet, PayLine sets it up on request.</p>
          <Link href="/demo#payroll" className="mt-3 inline-flex items-center gap-1 text-sm font-medium hover:underline">
            See a live payroll run <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </Card>
        <div id="free-funds" className="scroll-mt-24">
          <FaucetCard account={account} />
        </div>
      </div>

      <RecentPayouts payouts={payouts} />
    </div>
  );
}

/** For an individual: their own payouts, their pay, and how payroll reaches them. */
function PayeeOverview({ me, payouts, summary, payees }: { me: Me; payouts: Payout[]; summary: PayoutSummary; payees: Payee[] }) {
  const { viewer, account } = useSession();
  const mine = payees.filter((p) => p.owner === viewer);
  const invited = mine.filter((p) => p.status === "invited").length;
  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow={me.organization.name}
        title="Overview"
        description="Your payouts to Nigerian banks, and your own pay."
        actions={
          <ButtonLink href="/app/payouts/new" arrow>
            New payout
          </ButtonLink>
        }
      />

      <ReceivedInvites />

      <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
        <WalletHero />
        <div className="grid grid-cols-2 gap-4">
          <PaidCard summary={summary} />
          <Link href="/app/me" className="group">
            <Card className="flex h-full flex-col justify-between p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <p className="text-sm font-medium text-muted">My pay</p>
              <p className="mt-2 text-sm">{mine.length === 0 ? "No invites yet" : invited > 0 ? `${invited} invite${invited === 1 ? "" : "s"} to accept` : `${mine.length} set up`}</p>
            </Card>
          </Link>
          <Link href="/app/payouts/new" className="group">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <Send className="size-5" aria-hidden />
              <span className="text-sm font-medium">Pay a bank account</span>
            </Card>
          </Link>
          <a href="#free-funds" className="group">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <Droplets className="size-5" aria-hidden />
              <span className="text-sm font-medium">Get test USDC</span>
            </Card>
          </a>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <div id="free-funds" className="scroll-mt-24">
          <FaucetCard account={account} />
        </div>
        <Card className="p-4 sm:p-5">
          <p className="flex items-center gap-2 text-sm font-medium text-muted">
            <Lock className="size-3.5" aria-hidden /> How payroll works
          </p>
          <p className="mt-2 text-sm text-muted">
            Accept your invite in My pay, then pick your split and bank. Only you can change them.
          </p>
          <Link href="/demo#payroll" className="mt-3 inline-flex items-center gap-1 text-sm font-medium hover:underline">
            Watch a real payroll run <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>
        </Card>
      </div>

      <RecentPayouts payouts={payouts} />
    </div>
  );
}

function EmployerOverview({
  me,
  treasury,
  payouts,
  summary,
  runs,
  runsError,
  payees,
  refreshError,
}: {
  me: Me;
  treasury: Treasury;
  payouts: Payout[];
  summary: PayoutSummary;
  runs: PayrollRun[];
  runsError: unknown;
  payees: Payee[];
  refreshError: unknown;
}) {
  const { account } = useSession();
  const team = payees.filter((p) => p.employer === treasury.account);
  const active = team.filter((p) => p.status === "active").length;
  const lastRun = runs[0];

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow={me.organization.name}
        title="Overview"
        description="Your treasury, recent payouts and payroll at a glance."
        actions={
          <>
            <ButtonLink href="/app/payroll" variant="secondary">
              Run payroll
            </ButtonLink>
            <ButtonLink href="/app/payouts/new" arrow>
              New payout
            </ButtonLink>
          </>
        }
      />
      <RefreshNote error={refreshError} />
      <TreasuryNotReady treasury={treasury} />

      <div className="grid gap-4 lg:grid-cols-[1.25fr_1fr]">
        <div className="relative overflow-hidden rounded-[var(--radius-card)] bg-ink p-7 text-white">
          <div className="relative">
            <p className="text-sm font-medium text-white/60">Treasury balance</p>
            <p className="tabular mt-3 text-4xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-5xl">
              {usdc(treasury.usdc_balance)} <span className="text-2xl text-white/60">USDC</span>
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-white/70">
              <span className="inline-flex items-center gap-1">
                <Mono>{shortAddress(treasury.account, 6)}</Mono>
                <span className="[&_button]:text-white/60 [&_button:hover]:bg-white/10 [&_button:hover]:text-white">
                  <CopyButton value={treasury.account} label="Copy treasury address" />
                </span>
              </span>
              <span>Fee {treasury.fee_bps / 100}% per payout</span>
              <Link href="/app/fund" className="inline-flex items-center gap-1 font-medium text-white hover:underline">
                Add USDC from Base <ArrowUpRight className="size-3.5" aria-hidden />
              </Link>
              {treasury.url && treasury.url !== "#" && (
                <a href={treasury.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
                  View on explorer <ArrowUpRight className="size-3.5" aria-hidden />
                </a>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <PaidCard summary={summary} runs={runs} />
          <Card className="p-4 sm:p-5">
            <p className="text-sm font-medium text-muted">Active payees</p>
            <p className="tabular mt-2 text-lg font-semibold tracking-tight sm:text-2xl">{active}</p>
            <p className="mt-1 text-sm text-muted">{team.length - active} invited</p>
          </Card>
          <Link href="/app/payouts/new" className="group col-span-1">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <Send className="size-5" aria-hidden />
              <span className="text-sm font-medium">Pay a bank account</span>
            </Card>
          </Link>
          <Link href="/app/payees" className="group col-span-1">
            <Card className="flex h-full items-center gap-3 p-4 transition-colors sm:p-5 group-hover:border-ink/30">
              <UserPlus className="size-5" aria-hidden />
              <span className="text-sm font-medium">Invite a payee</span>
            </Card>
          </Link>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <BalancesCard />
        <FaucetCard account={account} />
      </div>

      <div className="grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <RecentPayouts payouts={payouts} />

        <div>
          <SectionTitle
            action={
              <Link href="/app/payroll" className="text-sm font-medium hover:underline">
                Payroll
              </Link>
            }
          >
            Latest payroll
          </SectionTitle>
          <Card className="p-6">
            {runsError ? (
              <p className="text-sm text-muted">Payroll runs didn&apos;t load. Open Payroll to try again.</p>
            ) : lastRun ? (
              <>
                <div className="flex items-center justify-between">
                  <p className="font-semibold">Run {lastRun.run_id}</p>
                  <StatusBadge status={lastRun.status} />
                </div>
                <p className="mt-1 text-sm text-muted">{formatDate(lastRun.created_at)} · {lastRun.legs.length} payees</p>
                <dl className="mt-5 space-y-2.5 text-sm">
                  <div className="flex justify-between">
                    <dt className="text-muted">Gross</dt>
                    <dd className="tabular font-medium">{usdc(lastRun.totals.gross_usdc)} USDC</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-muted">Naira paid</dt>
                    <dd className="tabular font-medium">{ngn(lastRun.totals.amount_ngn)}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-muted">Fees</dt>
                    <dd className="tabular font-medium">{usdc(lastRun.totals.fee_usdc)} USDC</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-muted">Transaction</dt>
                    <dd>
                      <TxLink hash={lastRun.transactions[0]?.hash} url={lastRun.transactions[0]?.url} />
                    </dd>
                  </div>
                </dl>
                <ButtonLink href={`/app/payroll/${lastRun.id}`} variant="secondary" className="mt-6 w-full">
                  Open run
                </ButtonLink>
              </>
            ) : (
              <EmptyState icon={<WalletCards className="size-5" />} title="No payroll runs yet" action={<ButtonLink href="/app/payroll">Start a run</ButtonLink>}>
                Invite your team, then pay everyone in one signature.
              </EmptyState>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
