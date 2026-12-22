"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { AlertTriangle, ArrowUpRight, Bot, CheckCircle2, Printer, ShieldCheck } from "lucide-react";
import { LogoMark } from "@/components/logo";
import { BankReference } from "@/components/app/bank-reference";
import { RateLines } from "@/components/app/rate-lines";
import { Badge, Button, ButtonLink, Card, Mono, Row, StatusBadge } from "@/components/ui";
import { SampleSource } from "@/lib/sample";
import { API_CONFIGURED, errorMessage, publicApi } from "@/lib/source";
import { ngn, shortAddress } from "@/lib/money";
import type { Receipt } from "@/lib/types";

function Explorer({ hash, sample }: { hash: string | null; sample: boolean }) {
  if (!hash) return <span className="text-muted">Not yet</span>;
  if (sample) return <Mono>{shortAddress(hash, 6)}</Mono>;
  return (
    <a href={`https://stellar.expert/explorer/testnet/tx/${hash}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
      <Mono>{shortAddress(hash, 6)}</Mono>
      <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}

export function ReceiptView({ id }: { id: string }) {
  const sample = id === "sample";
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [agent, setAgent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!sample && !API_CONFIGURED) {
      setError("The live back end isn't up yet, so live receipts can't be shown.");
      return;
    }
    const load = sample ? new SampleSource().sampleReceipt().then((r) => ({ receipt: r, via: "x402" as const })) : publicApi.receipt(id);
    load.then(
      ({ receipt: r, via }) => {
        setReceipt(r);
        setAgent(via === "x402");
      },
      (e: unknown) => setError(errorMessage(e)),
    );
  }, [id, sample]);

  return (
    <div className="min-h-dvh px-5 py-10 sm:py-16">
      <div className="mx-auto max-w-xl">
        <div className="mb-8 flex items-center justify-between print:hidden">
          <Link href="/" className="inline-flex items-center gap-2.5">
            <LogoMark />
            <span className="font-semibold tracking-tight">PayLine</span>
          </Link>
          <Button variant="secondary" size="sm" onClick={() => window.print()}>
            <Printer className="size-4" aria-hidden /> Print
          </Button>
        </div>

        {error ? (
          <Card className="p-8 text-center">
            <AlertTriangle className="mx-auto size-8 text-warn" aria-hidden />
            <p className="mt-4 font-semibold">This receipt isn&apos;t available</p>
            <p className="mt-1 text-sm text-muted">{error}</p>
            <p className="mt-1 text-sm text-muted">A payout&apos;s public receipt appears once its receipt is written on-chain. Check the link, or ask whoever sent it.</p>
            <ButtonLink href="/receipt/sample" variant="secondary" className="mt-6">
              See a sample receipt
            </ButtonLink>
          </Card>
        ) : !receipt ? (
          <Card className="h-[560px] animate-pulse" />
        ) : (
          <Card className="overflow-hidden">
            <div className="dot-grid relative overflow-hidden bg-ink px-8 pb-8 pt-7 text-white">
              <div className="relative">
                <div className="flex items-center justify-between">
                  <p className="text-xs font-semibold uppercase tracking-[0.16em] text-white/60">Rate receipt</p>
                  {sample && <Badge tone="warn">Sample data</Badge>}
                </div>
                <p className="tabular mt-5 text-5xl font-semibold tracking-tight">{ngn(receipt.amount_ngn)}</p>
                <p className="mt-2 text-white/70">
                  to <b className="font-semibold text-white">{receipt.bank.account_name}</b> · {receipt.bank.name} {receipt.bank.account_number}
                </p>
                <div className="mt-5 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1 text-xs font-medium text-ink">
                    {receipt.status === "paid" ? <CheckCircle2 className="size-3.5 text-ok" aria-hidden /> : null}
                    {receipt.status.replace(/_/g, " ")}
                  </span>
                  {agent && (
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-xs">
                      <Bot className="size-3.5" aria-hidden /> Paid by an agent over x402
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="px-8 py-6">
              <p className="text-sm text-muted">{receipt.gap}</p>
              <div className="mt-3">
                <RateLines
                  amountNgn={receipt.amount_ngn}
                  executedRate={receipt.executed_rate}
                  referenceRate={receipt.reference_rate}
                  referenceDate={receipt.reference_date}
                  gapBps={receipt.gap_bps}
                  feeUsdc={receipt.fee_usdc}
                  payUsdc={receipt.pay_usdc}
                  totalUsdc={receipt.total_usdc}
                />
              </div>

              <div className="mt-6 rounded-2xl bg-canvas p-5">
                <div className="flex items-center justify-between">
                  <p className="flex items-center gap-2 font-semibold">
                    <ShieldCheck className="size-4" aria-hidden /> Checked against the contract
                  </p>
                  <StatusBadge status={receipt.on_chain.state} />
                </div>
                <dl className="mt-2 divide-y divide-line">
                  <Row label="Deposit">
                    <Explorer hash={receipt.stellar_tx} sample={sample} />
                  </Row>
                  <Row label="Receipt written">
                    <Explorer hash={receipt.receipt?.tx ?? null} sample={sample} />
                  </Row>
                  {receipt.refund_tx && (
                    <Row label="Refund">
                      <Explorer hash={receipt.refund_tx} sample={sample} />
                    </Row>
                  )}
                  <Row label="Bank reference"><BankReference value={receipt.bank_reference} /></Row>
                  {receipt.on_chain.call && (
                    <Row label="Contract call">
                      <Mono>{receipt.on_chain.call}</Mono>
                    </Row>
                  )}
                </dl>
              </div>

              <dl className="mt-4 divide-y divide-line/70">
                <Row label="Reference">
                  <Mono>{receipt.reference}</Mono>
                </Row>
                <Row label="Payout">
                  <Mono>{receipt.payout_id}</Mono>
                </Row>
                <Row label="CBN rate source">{receipt.reference_source}</Row>
              </dl>
            </div>
            <div className="border-t border-line bg-canvas/60 px-8 py-4 text-center text-xs text-muted">{receipt.settlement}</div>
          </Card>
        )}
      </div>
    </div>
  );
}
