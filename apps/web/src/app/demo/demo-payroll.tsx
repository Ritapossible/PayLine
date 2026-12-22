"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, Play, Users } from "lucide-react";
import { Badge, Button, Card, Notice, Row } from "@/components/ui";
import type { DemoPayrollRun, DemoPayrollStatus } from "@/lib/demo-payroll";
import { ngn, rate, shortAddress, usdc } from "@/lib/money";
import { SETTLEMENT_LABEL } from "@/lib/types";

type Failure = { error?: { code?: string; message?: string } };

async function call<T>(method: "GET" | "POST"): Promise<{ ok: boolean; status: number; body: T & Failure }> {
  try {
    const res = await fetch("/api/demo/payroll", { method, cache: "no-store" });
    return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as T & Failure };
  } catch {
    return { ok: false, status: 0, body: { error: { code: "unreachable", message: "This site could not reach its server. Try again." } } as T & Failure };
  }
}

const LEG_STATUS: Record<string, string> = {
  settling: "USDC on chain, naira leg with the anchor",
  paying_bank: "Sent to the sandbox bank",
  paid: "Paid",
  refunded: "Refunded to the payee's wallet",
  needs_support: "Needs a person",
};

/**
 * "Run the demo payroll": the hosted API pays the seeded demo team (Ada, Tunde
 * and Ada's support agent) in one run_payroll call it signs with a small
 * testnet treasury that can pay but never invite or redirect anyone.
 */
export function DemoPayroll() {
  const [status, setStatus] = useState<(DemoPayrollStatus & Failure) | null>(null);
  const [run, setRun] = useState<DemoPayrollRun | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    const s = await call<DemoPayrollStatus>("GET");
    setStatus(s.body);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function start() {
    setBusy(true);
    setError(null);
    const r = await call<DemoPayrollRun>("POST");
    if (r.ok) setRun(r.body);
    else setError(r.body.error?.message ?? `The run did not start (${r.status}).`);
    setBusy(false);
    void refresh();
  }

  const off = status?.error?.code;
  const nextRun = status?.next_run_at ? new Date(status.next_run_at) : null;
  const waiting = nextRun !== null && nextRun.getTime() > Date.now();
  const tx = run?.transactions.find((t) => t.url);

  return (
    <Card id="demo-payroll" className="scroll-mt-24 p-6 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-lg font-semibold">
          <Users className="size-5" aria-hidden /> Run the demo payroll
        </p>
        <Badge tone="info">{SETTLEMENT_LABEL}</Badge>
      </div>
      <p className="mt-2 text-sm text-muted">
        One click pays the demo team in a single <code>run_payroll</code> call: Ada (70% naira, 30% USDC), Tunde (all naira) and Ada&apos;s support agent, whose pay
        follows Ada&apos;s split. PayLine&apos;s server signs with a small testnet treasury that can pay them but cannot invite anyone or change where pay goes.
      </p>

      {off ? (
        <div className="mt-5">
          <Notice tone="warn">{status?.error?.message ?? "The demo payroll is not available right now."}</Notice>
        </div>
      ) : (
        <>
          <dl className="mt-5 grid gap-1">
            <Row label="Demo treasury">
              {status ? (
                <a href={status.treasury_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs underline-offset-4 hover:underline">
                  {shortAddress(status.treasury, 6)} <ArrowUpRight className="size-3" aria-hidden />
                </a>
              ) : (
                "…"
              )}
            </Row>
            <Row label="Balance">{status ? `${usdc(status.usdc_balance)} USDC` : "…"}</Row>
            <Row label="Each run pays">{status ? `${status.ready_payees} payees × ${usdc(status.gross_usdc_per_payee)} USDC, plus the 0.5% fee as its own line` : "…"}</Row>
            <Row label="Runs in the last 24 hours">{status ? `${status.runs_today} of ${status.max_runs_per_day}` : "…"}</Row>
          </dl>
          <Button className="mt-5 w-full" size="lg" onClick={() => void start()} busy={busy} disabled={busy || !status || waiting}>
            <Play className="size-4" aria-hidden /> {waiting && nextRun ? `Next run at ${nextRun.toLocaleTimeString()}` : "Run the demo payroll"}
          </Button>
          <p className="mt-2 text-xs text-muted">Runs are spaced a few minutes apart for everyone together, so the testnet treasury lasts.</p>
        </>
      )}

      {error && (
        <div className="mt-4">
          <Notice tone="bad">{error}</Notice>
        </div>
      )}

      {run && (
        <div className="mt-6 rounded-3xl border border-line bg-canvas/60 p-5">
          <div className="flex items-center justify-between gap-3">
            <p className="font-semibold">Run {run.run_id}</p>
            <Badge tone={run.status === "completed" ? "ok" : "info"} dot>
              {run.status}
            </Badge>
          </div>
          <dl className="mt-3 grid gap-1">
            <Row label="Gross">{usdc(run.totals.gross_usdc)} USDC</Row>
            <Row label="Fee (its own line)">{usdc(run.totals.fee_usdc, true)} USDC</Row>
            <Row label="Naira to banks">{ngn(run.totals.amount_ngn)}</Row>
            <Row label="USDC to wallets">{usdc(run.totals.usdc_leg_usdc)} USDC</Row>
            <Row label="Rate">₦{rate(run.reference_rate)} per USDC</Row>
          </dl>
          <ul className="mt-4 space-y-1 text-sm">
            {run.legs.map((l) => (
              <li key={l.payee_id} className="flex justify-between gap-3">
                <span>
                  Payee {l.payee_id} · {l.naira_bps / 100}% naira
                </span>
                <span className="text-muted">{LEG_STATUS[l.status] ?? l.status}</span>
              </li>
            ))}
          </ul>
          {tx?.url && (
            <a href={tx.url} target="_blank" rel="noreferrer" className="mt-4 inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline">
              See the one transaction that paid everyone <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          )}
        </div>
      )}
    </Card>
  );
}
