"use client";

import Link from "next/link";
import { FileText } from "lucide-react";
import { ErrorPanel, formatDate, LoadingCard, PayeeName } from "@/components/app/common";
import { Card, EmptyState, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData } from "@/lib/session";
import { ngn, usdc } from "@/lib/money";

export default function Payslips() {
  const data = useData((s) => s.payslips());
  return (
    <div className="space-y-8">
      <PageHeader
        back={{ href: "/app", label: "Overview" }}
        eyebrow="Payroll"
        title="Payslips"
        description="One per payee per run: naira received, our rate, the CBN rate, the gap and the fee, checked against the contract."
      />
      {data.error ? (
        <ErrorPanel error={data.error} retry={data.reload} />
      ) : !data.data ? (
        <LoadingCard rows={6} />
      ) : (
        <Card className="overflow-hidden">
          {data.data.length === 0 ? (
            <EmptyState icon={<FileText className="size-5" />} title="No payslips yet">
              Payslips appear once a payroll run is signed and settles.
            </EmptyState>
          ) : (
            <Table head={["Payee", "Run", "Gross", "Naira received", "USDC kept", "Status"]}>
              {data.data.map((p) => (
                <tr key={p.id} className="hover:bg-canvas/60">
                  <td className="px-5 py-3.5">
                    <Link href={`/app/payslips/${p.id}`} className="block hover:underline">
                      <PayeeName payee={{ id: p.payee_id, owner: p.owner, kind: p.kind, agent: null }} sub={false} />
                    </Link>
                  </td>
                  <td className="px-5 py-3.5 text-sm">
                    <p className="font-medium">{p.run_id}</p>
                    <p className="text-xs text-muted">{formatDate(p.created_at, false)}</p>
                  </td>
                  <td className="tabular px-5 py-3.5">{usdc(p.gross_usdc)} USDC</td>
                  <td className="tabular px-5 py-3.5 font-medium">{p.naira_bps > 0 ? ngn(p.amount_ngn) : "—"}</td>
                  <td className="tabular px-5 py-3.5">{usdc(p.usdc_leg_usdc)} USDC</td>
                  <td className="px-5 py-3.5 text-right">
                    <StatusBadge status={p.status} />
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}
    </div>
  );
}
