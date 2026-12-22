"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Printer } from "lucide-react";
import { AddressLine, ErrorPanel, formatDate, LoadingCard, PayeeName, RateLines, TxLink } from "@/components/app/common";
import { BankReference } from "@/components/app/bank-reference";
import { Button, Card, Mono, Notice, PageHeader, Row, StatusBadge } from "@/components/ui";
import { useData } from "@/lib/session";
import { usdc } from "@/lib/money";
import type { PayslipDetail } from "@/lib/types";

const FIELD: Record<PayslipDetail["on_chain"]["mismatches"][number], string> = {
  gross_usdc: "gross pay",
  usdc_leg_usdc: "USDC to the wallet",
  naira_leg_usdc: "USDC for the naira",
  amount_ngn: "naira amount",
  fee_usdc: "fee",
  reference_rate: "CBN rate",
  reference_date: "CBN rate date",
  quote_id: "quote",
  executed_rate: "our rate",
  gap_bps: "gap to the CBN rate",
};

/** What the contract's copy of this receipt says, in words that fit what was actually checked. */
function ProofText({ proof }: { proof: PayslipDetail["on_chain"] }) {
  switch (proof.state) {
    case "verified":
      return <p className="mt-3 text-xs text-muted">PayLine read this receipt back from the contract and every compared field matches its own record.</p>;
    case "mismatch":
      return (
        <div className="mt-3">
          <Notice tone="bad">
            <p className="font-medium">The contract&apos;s receipt doesn&apos;t match this payslip.</p>
            <p className="mt-1">
              {proof.mismatches.length > 0 ? `Different on-chain: ${proof.mismatches.map((m) => FIELD[m] ?? m).join(", ")}.` : "A compared field differs on-chain."} Trust the contract&apos;s copy, and contact your employer.
            </p>
            {proof.message && <p className="mt-1 text-xs">{proof.message}</p>}
          </Notice>
        </div>
      );
    case "not_written":
      return (
        <div className="mt-3">
          <Notice tone="warn">The contract has no receipt for this leg yet, so nothing could be compared. It is written when the run&apos;s transaction lands.{proof.message ? ` ${proof.message}` : ""}</Notice>
        </div>
      );
    default:
      return (
        <div className="mt-3">
          <Notice tone="warn">Stellar couldn&apos;t be read just now, so this payslip isn&apos;t checked against the contract yet. Reload in a minute.{proof.message ? ` ${proof.message}` : ""}</Notice>
        </div>
      );
  }
}

export default function PayslipPage() {
  const { id } = useParams<{ id: string }>();
  const data = useData((s) => s.payslip(id), [id]);
  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data) return <LoadingCard rows={8} />;
  const p = data.data;

  return (
    <div className="space-y-8">
      <Link href="/app/payslips" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink print:hidden">
        <ArrowLeft className="size-4" aria-hidden /> Payslips
      </Link>
      <PageHeader
        eyebrow={`Payslip · run ${p.run_id}`}
        title={`${usdc(p.gross_usdc)} USDC gross`}
        description={formatDate(p.created_at)}
        actions={
          <>
            <StatusBadge status={p.status} />
            <Button variant="secondary" size="sm" onClick={() => window.print()} className="print:hidden">
              <Printer className="size-4" aria-hidden /> Print
            </Button>
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
        <Card className="p-6">
          <PayeeName payee={{ id: p.payee_id, owner: p.owner, kind: p.kind, agent: null }} />
          <dl className="mt-5 divide-y divide-line/70">
            <Row label="Gross pay">{usdc(p.gross_usdc, true)} USDC</Row>
            <Row label="Split">
              {p.naira_bps / 100}% naira · {100 - p.naira_bps / 100}% USDC
            </Row>
            <Row label="USDC to the wallet">{usdc(p.usdc_leg_usdc, true)} USDC</Row>
            <Row label="USDC for the naira">{usdc(p.naira_leg_usdc, true)} USDC</Row>
          </dl>
          {p.naira_bps > 0 && (
            <div className="mt-4 rounded-2xl bg-canvas px-4 py-1">
              <RateLines amountNgn={p.amount_ngn} executedRate={p.executed_rate} referenceRate={p.reference_rate} referenceDate={p.reference_date} gapBps={p.gap_bps} feeUsdc={p.fee_usdc} />
            </div>
          )}
          {p.gap && <p className="mt-3 text-sm text-muted">{p.gap}</p>}
          {p.failure && (
            <div className="mt-4">
              <Notice tone="warn">{p.failure}</Notice>
            </div>
          )}
        </Card>

        <div className="space-y-6">
          <Card className="p-6">
            <p className="font-semibold">Where it went</p>
            <dl className="mt-2 divide-y divide-line/70">
              <Row label="USDC wallet">
                <AddressLine address={p.usdc_wallet} />
              </Row>
              {p.bank && (
                <>
                  <Row label="Bank account">
                    {p.bank.account_name} · {p.bank.bank_name} {p.bank.account_number}
                  </Row>
                  <Row label="Bank reference"><BankReference value={p.bank_reference} /></Row>
                </>
              )}
              {p.refund_tx && (
                <Row label="Refund to wallet">
                  <TxLink hash={p.refund_tx} />
                </Row>
              )}
            </dl>
          </Card>
          <Card className="p-6">
            <div className="flex items-center justify-between">
              <p className="font-semibold">On-chain proof</p>
              <StatusBadge status={p.on_chain.state} />
            </div>
            <dl className="mt-2 divide-y divide-line/70">
              <Row label="Payroll transaction">
                <TxLink hash={p.transaction.hash} url={p.transaction.url} />
              </Row>
              <Row label="Ledger">{p.transaction.ledger ?? "Pending"}</Row>
              <Row label="Contract call">
                <Mono>{p.on_chain.call}</Mono>
              </Row>
            </dl>
            <ProofText proof={p.on_chain} />
          </Card>
          <p className="text-xs text-muted">{p.settlement}</p>
        </div>
      </div>
    </div>
  );
}
