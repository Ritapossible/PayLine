"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Download, Send } from "lucide-react";
import { ErrorPanel, formatDate, InlineError, LoadingCard, SettlementLine } from "@/components/app/common";
import { Button, ButtonLink, Card, cx, EmptyState, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { allPayouts, errorMessage } from "@/lib/source";
import { csvRows } from "@/lib/csv";
import { ngn, usdc } from "@/lib/money";
import type { Payout } from "@/lib/types";

const FILTERS: { label: string; match: (p: Payout) => boolean }[] = [
  { label: "All", match: () => true },
  { label: "In flight", match: (p) => ["awaiting_funds", "funded", "settled", "paying_bank", "refunding"].includes(p.status) },
  { label: "Paid", match: (p) => p.status === "paid" },
  { label: "Refunded or expired", match: (p) => ["refunded", "expired", "needs_support"].includes(p.status) },
];

function csv(rows: Payout[]): string {
  return csvRows(
    ["id", "reference", "status", "amount_ngn", "total_usdc", "created_at"],
    rows.map((p) => [p.id, p.reference, p.status, p.amount_ngn, p.total_usdc, p.created_at]),
  );
}

export default function Payouts() {
  const { session, source } = useSession();
  const data = useData((s) => s.payouts());
  // Pages after the first, loaded on demand.
  const [more, setMore] = useState<{ rows: Payout[]; cursor: string | null } | null>(null);
  const [busy, setBusy] = useState<"more" | "csv" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState(0);
  const loaded = useMemo(() => [...(data.data?.data ?? []), ...(more?.rows ?? [])], [data.data, more]);
  const cursor = more ? more.cursor : (data.data?.next_cursor ?? null);
  const rows = useMemo(() => loaded.filter((FILTERS[filter] ?? FILTERS[0])?.match ?? (() => true)), [loaded, filter]);

  async function loadMore() {
    if (!source || !cursor) return;
    setBusy("more");
    setError(null);
    try {
      const page = await source.payouts({ cursor });
      setMore((m) => ({ rows: [...(m?.rows ?? []), ...page.data], cursor: page.next_cursor }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  /** Exports every payout, not just the pages on screen. */
  async function download() {
    if (!source) return;
    setBusy("csv");
    setError(null);
    try {
      const all = await allPayouts(source);
      if (!all.complete) setError(`The export holds the newest ${all.data.length} payouts. Ask support for the rest.`);
      const blob = new Blob([csv(all.data)], { type: "text/csv" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `payline-payouts${session?.mode === "sample" ? "-sample" : ""}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
    } catch (e) {
      setError(`The export didn't finish: ${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader
        back={{ href: "/app", label: "Overview" }}
        eyebrow="Payouts"
        title="Bank payouts"
        description="Every naira payout, its status and its rate receipt."
        actions={
          <>
            <Button variant="secondary" onClick={() => void download()} busy={busy === "csv"} disabled={loaded.length === 0}>
              <Download className="size-4" aria-hidden /> Export CSV
            </Button>
            <ButtonLink href="/app/payouts/new" arrow>
              New payout
            </ButtonLink>
          </>
        }
      />

      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f, i) => (
          <button
            key={f.label}
            type="button"
            onClick={() => setFilter(i)}
            className={cx("rounded-full border px-4 py-1.5 text-sm transition-colors", filter === i ? "border-ink bg-ink text-white" : "border-line-strong bg-card text-muted hover:text-ink")}
          >
            {f.label}
          </button>
        ))}
      </div>

      <SettlementLine />
      <InlineError message={error} />

      {data.error ? (
        <ErrorPanel error={data.error} retry={data.reload} />
      ) : !data.data ? (
        <LoadingCard rows={6} />
      ) : (
        <Card className="overflow-hidden">
          {rows.length === 0 ? (
            <EmptyState icon={<Send className="size-5" />} title="Nothing here" action={<ButtonLink href="/app/payouts/new">New payout</ButtonLink>}>
              Payouts you create, or that your agents pay over x402, appear in this list.
            </EmptyState>
          ) : (
            <Table head={["Reference", "Status", "Naira", "USDC total", "Created"]}>
              {rows.map((p) => (
                <tr key={p.id} className="hover:bg-canvas/60">
                  <td className="px-5 py-3.5">
                    <Link href={`/app/payouts/${p.id}`} className="font-medium hover:underline">
                      {p.reference}
                    </Link>
                    {p.x402 && <span className="ml-2 rounded-full bg-ink px-2 py-0.5 text-[0.65rem] font-medium text-white">Agent</span>}
                    <p className="font-mono text-xs text-muted">{p.id}</p>
                  </td>
                  <td className="px-5 py-3.5">
                    <StatusBadge status={p.status} />
                  </td>
                  <td className="tabular px-5 py-3.5 font-medium">{ngn(p.amount_ngn)}</td>
                  <td className="tabular px-5 py-3.5">{usdc(p.total_usdc)}</td>
                  <td className="px-5 py-3.5 text-right text-muted">{formatDate(p.created_at)}</td>
                </tr>
              ))}
            </Table>
          )}
          {cursor && (
            <div className="border-t border-line px-5 py-3 text-center">
              <Button variant="ghost" size="sm" onClick={() => void loadMore()} busy={busy === "more"}>
                Load older payouts
              </Button>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
