"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { History, Lock, Play, Users, WalletCards } from "lucide-react";
import { ErrorPanel, formatDate, InlineError, LoadingCard, PayeeName, SectionTitle, SplitBar } from "@/components/app/common";
import { Button, ButtonLink, Card, EmptyState, Input, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { fromUnits, ngn, parseUsdcInput, toUnits, usdc, USDC_DECIMALS } from "@/lib/money";
import { errorMessage, isForbidden } from "@/lib/source";
import { lastPaidAmounts } from "@/lib/payroll";

/** For an account that isn't the registry's employer: the API runs payroll only for the treasury's organization. */
function NotEmployer() {
  return (
    <div className="space-y-8">
      <PageHeader back={{ href: "/app", label: "Overview" }} eyebrow="Payroll" title="Payroll is run by your employer" description="This account isn't the payroll registry's employer, so it can't preview or sign a run." />
      <Card className="flex gap-3 p-6">
        <Lock className="mt-0.5 size-5 shrink-0" aria-hidden />
        <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
          <p className="font-medium">Only the treasury&apos;s organization runs payroll</p>
          <p className="mt-1 text-muted">
            PayLine runs payroll for the organization that signs in with the registry&apos;s treasury account. If you&apos;re paid through PayLine, your invite and your pay settings are in My pay, and only your own wallet can change them.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <ButtonLink href="/app/me" variant="secondary">
              Open My pay
            </ButtonLink>
            <ButtonLink href="/demo#demo-payroll" variant="secondary">
              <Play className="size-4" aria-hidden /> Watch a real payroll run
            </ButtonLink>
          </div>
        </div>
      </Card>
      <Card className="flex gap-3 p-6">
        <Users className="mt-0.5 size-5 shrink-0" aria-hidden />
        <div className="min-w-0 text-sm">
          <p className="font-medium">See payroll run without being an employer</p>
          <p className="mt-1 text-muted">
            The demo payroll pays a seeded team in one <code>run_payroll</code> call on Stellar testnet: naira to sandbox bank accounts and USDC to wallets, with every
            receipt written in the same transaction. Anyone can start it, and you get the transaction link and receipts to check.
          </p>
        </div>
      </Card>
    </div>
  );
}

export default function Payroll() {
  const router = useRouter();
  const { source } = useSession();
  const data = useData(async (s) => {
    const [payees, runs, treasury] = await Promise.all([s.payees(), s.payrollRuns(), s.treasury()]);
    return { payees, runs, treasury };
  });
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const active = useMemo(() => (data.data?.payees ?? []).filter((p) => p.status === "active"), [data.data]);
  const lines = active.flatMap((p) => {
    const gross = parseUsdcInput(amounts[p.id] ?? "");
    return gross ? [{ payee_id: p.id, gross_usdc: gross }] : [];
  });
  const gross = fromUnits(lines.reduce((t, l) => t + toUnits(l.gross_usdc, USDC_DECIMALS), 0n), USDC_DECIMALS);

  // The newest run that actually paid: never an expired or failed preview.
  const lastAmounts = useMemo(() => lastPaidAmounts(data.data?.runs ?? []), [data.data]);

  function fillFromLastRun() {
    if (lastAmounts) setAmounts(lastAmounts);
  }

  async function preview() {
    if (!source || lines.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const run = await source.previewPayroll(lines);
      router.push(`/app/payroll/${run.id}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  if (data.error && isForbidden(data.error)) return <NotEmployer />;
  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data) return <LoadingCard rows={8} />;
  const { runs, treasury } = data.data;

  return (
    <div className="space-y-8">
      <PageHeader
        back={{ href: "/app", label: "Overview" }}
        eyebrow="Payroll"
        title="Pay your team"
        description="Enter each person's gross pay in USDC. Their own split decides how much lands in naira and how much stays in USDC."
        actions={
          lastAmounts && (
            <Button variant="secondary" onClick={fillFromLastRun}>
              <History className="size-4" aria-hidden /> Use last run&apos;s amounts
            </Button>
          )
        }
      />

      <Card className="overflow-hidden">
        {active.length === 0 ? (
          <EmptyState icon={<Users className="size-5" />} title="No active payees yet" action={<ButtonLink href="/app/payees">Invite payees</ButtonLink>}>
            A payee becomes active once they accept your invite and choose where their pay goes.
          </EmptyState>
        ) : (
          <>
            <Table head={["Payee", "Their split", "Bank account", "Gross pay (USDC)"]}>
              {active.map((p) => (
                <tr key={p.id}>
                  <td className="px-5 py-3.5">
                    <PayeeName payee={p} />
                  </td>
                  <td className="px-5 py-3.5">
                    <SplitBar nairaBps={p.destination?.naira_bps ?? 0} />
                  </td>
                  <td className="px-5 py-3.5 text-sm">
                    {p.destination?.bank ? (
                      <>
                        <p className="font-medium">{p.destination.bank.account_name}</p>
                        <p className="text-xs text-muted">
                          {p.destination.bank.bank_name} {p.destination.bank.account_number}
                        </p>
                      </>
                    ) : (
                      <span className="text-muted">USDC only</span>
                    )}
                  </td>
                  <td className="px-5 py-3.5">
                    <div className="ml-auto w-40">
                      <Input
                        inputMode="decimal"
                        placeholder="0.00"
                        value={amounts[p.id] ?? ""}
                        onChange={(e) => setAmounts((a) => ({ ...a, [p.id]: e.target.value }))}
                        className="tabular text-right"
                        aria-label={`Gross pay for payee ${p.id}`}
                      />
                    </div>
                  </td>
                </tr>
              ))}
            </Table>
            <div className="flex flex-col gap-4 border-t border-line bg-canvas/50 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="text-sm">
                <p>
                  <span className="text-muted">Gross for {lines.length} payees: </span>
                  <span className="tabular font-semibold">{usdc(gross)} USDC</span>
                </p>
                <p className="text-muted">
                  Treasury holds {usdc(treasury.usdc_balance)} USDC. The fee ({treasury.fee_bps / 100}%) is added on its own line in the preview.
                </p>
              </div>
              <Button size="lg" arrow onClick={preview} busy={busy} disabled={lines.length === 0}>
                Preview with firm quotes
              </Button>
            </div>
          </>
        )}
      </Card>
      <InlineError message={error} />

      <div>
        <SectionTitle>Past runs</SectionTitle>
        <Card className="overflow-hidden">
          {runs.length === 0 ? (
            <EmptyState icon={<WalletCards className="size-5" />} title="No runs yet">
              Your previews and runs appear here.
            </EmptyState>
          ) : (
            <Table head={["Run", "Status", "Payees", "Gross", "Naira paid", "Created"]}>
              {runs.map((r) => (
                <tr key={r.id} className="hover:bg-canvas/60">
                  <td className="px-5 py-3.5">
                    <Link href={`/app/payroll/${r.id}`} className="font-medium hover:underline">
                      Run {r.run_id}
                    </Link>
                  </td>
                  <td className="px-5 py-3.5">
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="px-5 py-3.5">{r.legs.length}</td>
                  <td className="tabular px-5 py-3.5">{usdc(r.totals.gross_usdc)} USDC</td>
                  <td className="tabular px-5 py-3.5">{ngn(r.totals.amount_ngn)}</td>
                  <td className="px-5 py-3.5 text-right text-muted">{formatDate(r.created_at)}</td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>
    </div>
  );
}
