"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect } from "react";
import { ArrowLeft, PenLine } from "lucide-react";
import { Countdown, ErrorPanel, formatDate, InlineError, LoadingCard, PayeeName, SectionTitle, SignerNote, TxLink, useSignAndSubmit } from "@/components/app/common";
import { Button, Card, Notice, PageHeader, Stat, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { ngn, rate, usdc } from "@/lib/money";
import type { PayrollRun } from "@/lib/types";

function earliestExpiry(run: PayrollRun): string | null {
  const times = run.legs.flatMap((l) => (l.quote_expires_at ? [l.quote_expires_at] : []));
  return times.length ? times.reduce((a, b) => (a < b ? a : b)) : null;
}

export default function PayrollRunPage() {
  const { id } = useParams<{ id: string }>();
  const { session } = useSession();
  const data = useData((s) => s.payrollRun(id), [id]);
  const signer = useSignAndSubmit();
  const { reload } = data;
  const status = data.data?.status;

  useEffect(() => {
    if (status !== "in_progress" && status !== "settling") return;
    const timer = setInterval(reload, 6000);
    return () => clearInterval(timer);
  }, [status, reload]);

  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data) return <LoadingCard rows={8} />;
  const run = data.data;
  const expiry = run.status === "awaiting_signature" ? earliestExpiry(run) : null;
  const toSign = run.transactions.filter((t) => t.kind === "run_payroll");

  return (
    <div className="space-y-8">
      <Link href="/app/payroll" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Payroll
      </Link>
      <PageHeader
        eyebrow={`Payroll · ${formatDate(run.created_at)}`}
        title={`Run ${run.run_id}`}
        description={`${run.legs.length} payees. One signature pays every leg in each group of up to 50 and writes every receipt in the same transaction.`}
        actions={
          <div className="flex items-center gap-2">
            {expiry && <Countdown until={expiry} label="Quotes hold" />}
            <StatusBadge status={run.status} />
          </div>
        }
      />

      <Card className="grid gap-6 p-6 sm:grid-cols-4">
        <Stat label="Gross pay" value={`${usdc(run.totals.gross_usdc)}`} sub="USDC" />
        <Stat label="Fees, own line" value={`${usdc(run.totals.fee_usdc)}`} sub={`USDC · ${run.fee_bps / 100}%`} />
        <Stat label="Total to sign" value={`${usdc(run.totals.total_usdc)}`} sub="USDC from the treasury" />
        <Stat label="Naira to banks" value={ngn(run.totals.amount_ngn)} sub={`CBN ₦${rate(run.reference_rate)} on ${run.reference_date}`} />
      </Card>

      <div>
        <SectionTitle>Signatures</SectionTitle>
        <div className="grid gap-3 md:grid-cols-2">
          {toSign.map((tx) => {
            const count = run.legs.filter((l) => l.chunk === (tx.chunk ?? 0)).length;
            return (
              <Card key={tx.id} className="flex flex-wrap items-center justify-between gap-4 p-5">
                <div>
                  <p className="font-medium">
                    Group {(tx.chunk ?? 0) + 1} · {count} payees
                  </p>
                  <SignerNote source={tx.source} />
                  {tx.hash && tx.status !== "prepared" && (
                    <p className="mt-1 text-xs text-muted">
                      Transaction <TxLink hash={tx.hash} url={tx.url} />
                    </p>
                  )}
                  {tx.error && <p className="mt-1 text-xs text-bad">{tx.error}</p>}
                </div>
                {tx.status === "prepared" ? (
                  <Button
                    onClick={async () => {
                      if (await signer.run(tx)) reload();
                    }}
                    busy={signer.busy === tx.id}
                    disabled={expiry !== null && new Date(expiry).getTime() < Date.now()}
                  >
                    <PenLine className="size-4" aria-hidden /> {session?.mode === "live" ? "Sign in Freighter" : "Sign (sample)"}
                  </Button>
                ) : (
                  <StatusBadge status={tx.status} />
                )}
              </Card>
            );
          })}
        </div>
        <div className="mt-3">
          <InlineError message={signer.error} />
        </div>
      </div>

      <div>
        <SectionTitle>Legs</SectionTitle>
        <Card className="overflow-hidden">
          <Table head={["Payee", "Gross", "Naira leg", "USDC leg", "Fee", "Status"]}>
            {run.legs.map((l) => (
              <tr key={l.payee_id} className="align-top">
                <td className="px-5 py-4">
                  <PayeeName payee={{ id: l.payee_id, owner: l.owner, kind: l.kind, agent: null }} />
                </td>
                <td className="tabular px-5 py-4 font-medium">{usdc(l.gross_usdc)}</td>
                <td className="px-5 py-4">
                  {l.naira_bps > 0 ? (
                    <>
                      <p className="tabular font-medium">{ngn(l.amount_ngn)}</p>
                      <p className="text-xs text-muted">
                        {usdc(l.naira_leg_usdc)} USDC at ₦{l.executed_rate ? rate(l.executed_rate) : "—"}
                        {l.gap_bps !== null && ` · ${l.gap_bps} bps under CBN`}
                      </p>
                      {l.bank && (
                        <p className="text-xs text-muted">
                          {l.bank.account_name} · {l.bank.bank_name}
                        </p>
                      )}
                    </>
                  ) : (
                    <span className="text-muted">None</span>
                  )}
                </td>
                <td className="tabular px-5 py-4">{usdc(l.usdc_leg_usdc)}</td>
                <td className="tabular px-5 py-4 text-muted">{usdc(l.fee_usdc)}</td>
                <td className="px-5 py-4 text-right">
                  <StatusBadge status={l.status} />
                  {l.failure && <p className="mt-1 text-xs text-bad">{l.failure}</p>}
                </td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>

      <Notice tone="info">
        Naira legs are paid only after the contract&apos;s receipt for each leg is read back. If a bank transfer fails, that leg&apos;s USDC is refunded to the payee&apos;s own wallet. {run.settlement}.
      </Notice>
    </div>
  );
}
