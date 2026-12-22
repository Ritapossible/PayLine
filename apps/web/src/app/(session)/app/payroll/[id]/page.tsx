"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, PenLine, RefreshCw } from "lucide-react";
import {
  Countdown,
  ErrorPanel,
  formatDate,
  LoadingCard,
  PayeeName,
  RefreshNote,
  SectionTitle,
  SignerFeedback,
  SignerNote,
  TxLink,
  useCountdown,
  useSignAndSubmit,
  useSignerFor,
} from "@/components/app/common";
import { Button, Card, Notice, PageHeader, Stat, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import { ngn, rate, usdc } from "@/lib/money";
import type { PayrollRun, PreparedTransaction } from "@/lib/types";

function earliestExpiry(run: PayrollRun): string | null {
  const times = run.legs.flatMap((l) => (l.quote_expires_at ? [l.quote_expires_at] : []));
  return times.length ? times.reduce((a, b) => (a < b ? a : b)) : null;
}

function SignButton({ tx, expired, busy, onSign }: { tx: PreparedTransaction; expired: boolean; busy: boolean; onSign: () => void }) {
  const { label, blocked } = useSignerFor(tx);
  return (
    <div className="flex flex-col items-end gap-2">
      <Button onClick={onSign} busy={busy} disabled={expired || blocked !== null}>
        <PenLine className="size-4" aria-hidden /> {label}
      </Button>
      {blocked && <p className="max-w-xs text-right text-xs text-warn">{blocked}</p>}
    </div>
  );
}

/** Previews the same payees and amounts again, with new firm quotes. */
function useFreshQuotes(run: PayrollRun | null) {
  const { source } = useSession();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function refresh() {
    if (!source || !run) return;
    setBusy(true);
    setError(null);
    try {
      const next = await source.previewPayroll(run.legs.map((l) => ({ payee_id: l.payee_id, gross_usdc: l.gross_usdc })));
      router.push(`/app/payroll/${next.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }
  return { busy, error, refresh };
}

export default function PayrollRunPage() {
  const { id } = useParams<{ id: string }>();
  const data = useData((s) => s.payrollRun(id), [id]);
  const signer = useSignAndSubmit();
  const fresh = useFreshQuotes(data.data);
  const { reload } = data;
  const status = data.data?.status;
  const expiry = data.data?.status === "awaiting_signature" ? earliestExpiry(data.data) : null;
  // Ticks every second, so the sign buttons turn off the moment the quotes lapse.
  const left = useCountdown(expiry);

  useEffect(() => {
    if (status !== "in_progress" && status !== "settling") return;
    const timer = setInterval(reload, 6000);
    return () => clearInterval(timer);
  }, [status, reload]);

  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data) return <LoadingCard rows={8} />;
  const run = data.data;
  const toSign = run.transactions.filter((t) => t.kind === "run_payroll");
  const expired = run.status === "expired" || left === 0;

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

      <RefreshNote error={data.refreshError} />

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
                  <SignButton
                    tx={tx}
                    expired={expired}
                    busy={signer.busy === tx.id}
                    onSign={async () => {
                      await signer.run(tx);
                      // Reload either way: a refusal can change the run's status too.
                      reload();
                    }}
                  />
                ) : (
                  <StatusBadge status={tx.status} />
                )}
              </Card>
            );
          })}
        </div>
        {expired && run.status !== "completed" && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-warn-soft px-4 py-3 text-sm text-warn">
            <span>These quotes have expired, so the contract would refuse this run. Preview it again for fresh quotes; nothing was paid.</span>
            <Button variant="secondary" size="sm" onClick={() => void fresh.refresh()} busy={fresh.busy}>
              <RefreshCw className="size-3.5" aria-hidden /> Get fresh quotes
            </Button>
          </div>
        )}
        <div className="mt-3 space-y-3">
          <SignerFeedback signer={signer} error={fresh.error} />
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
                        {l.gap_bps !== null && <> · <span className="font-mono text-teal-ink">{l.gap_bps} bps</span> under CBN</>}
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
