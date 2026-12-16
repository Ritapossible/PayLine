"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { Download, Send } from "lucide-react";
import { ErrorPanel, formatDate, LoadingCard } from "@/components/app/common";
import { Button, ButtonLink, Card, cx, EmptyState, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { ngn, usdc } from "@/lib/money";
import type { Payout } from "@/lib/types";

const FILTERS: { label: string; match: (p: Payout) => boolean }[] = [
  { label: "All", match: () => true },
  { label: "In flight", match: (p) => ["awaiting_funds", "funded", "settled", "paying_bank", "refunding"].includes(p.status) },
  { label: "Paid", match: (p) => p.status === "paid" },
  { label: "Refunded or expired", match: (p) => ["refunded", "expired", "needs_support"].includes(p.status) },
];

function csv(rows: Payout[]): string {
  const head = ["id", "reference", "status", "amount_ngn", "total_usdc", "created_at"];
  const safe = (v: string) => (/^[=+\-@]/.test(v) ? `'${v}` : v);
  return [head.join(","), ...rows.map((p) => [p.id, p.reference, p.status, p.amount_ngn, p.total_usdc, p.created_at].map((v) => `"${safe(v).replace(/"/g, '""')}"`).join(","))].join("\n");
}

export default function Payouts() {
  const { session } = useSession();
  const data = useData((s) => s.payouts());
  const [filter, setFilter] = useState(0);
  const rows = useMemo(() => (data.data ?? []).filter((FILTERS[filter] ?? FILTERS[0])?.match ?? (() => true)), [data.data, filter]);

  function download() {
    const blob = new Blob([csv(data.data ?? [])], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `payline-payouts${session?.mode === "sample" ? "-sample" : ""}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Payouts"
        title="Bank payouts"
        description="Every naira payout, its status and its rate receipt."
        actions={
          <>
            <Button variant="secondary" onClick={download} disabled={!data.data?.length}>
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
        </Card>
      )}
    </div>
  );
}
