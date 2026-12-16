"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Bot, ExternalLink, RefreshCw, Timer } from "lucide-react";
import { Button, Card, CopyButton, cx, Mono, Notice, Row, Skeleton } from "../ui";
import { useSession } from "@/lib/session";
import { bps, ngn, rate, shortAddress, usdc } from "@/lib/money";
import { API_URL, errorMessage } from "@/lib/source";
import type { Payee, PreparedTransaction } from "@/lib/types";

export function ErrorPanel({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = errorMessage(error);
  const unreachable = message.startsWith("Can't reach");
  return (
    <Card className="p-6">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
        <div className="flex-1">
          <p className="font-medium">{unreachable ? "The Payline API isn't answering" : "That didn't load"}</p>
          <p className="mt-1 text-sm text-muted">{message}</p>
          {unreachable && (
            <p className="mt-2 text-sm text-muted">
              Start it with <Mono>pnpm api</Mono> and add this site&apos;s origin to <Mono>API_CORS_ORIGINS</Mono>, or set <Mono>NEXT_PUBLIC_PAYLINE_API_URL</Mono>. API: <Mono>{API_URL}</Mono>
            </p>
          )}
        </div>
        {retry && (
          <Button variant="secondary" size="sm" onClick={retry}>
            <RefreshCw className="size-3.5" aria-hidden /> Try again
          </Button>
        )}
      </div>
    </Card>
  );
}

export function LoadingCard({ rows = 4 }: { rows?: number }) {
  return (
    <Card className="space-y-4 p-6">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-5" />
      ))}
    </Card>
  );
}

/** Seconds left until `until`, ticking. */
export function useCountdown(until: string | null | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [until]);
  if (!until) return null;
  return Math.max(0, Math.floor((new Date(until).getTime() - now) / 1000));
}

export function Countdown({ until, label = "Quote holds" }: { until: string | null | undefined; label?: string }) {
  const left = useCountdown(until);
  if (left === null) return null;
  const mm = String(Math.floor(left / 60)).padStart(2, "0");
  const ss = String(left % 60).padStart(2, "0");
  const expired = left === 0;
  return (
    <span className={cx("tabular inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", expired ? "bg-bad-soft text-bad" : left < 60 ? "bg-warn-soft text-warn" : "bg-canvas text-muted")}>
      <Timer className="size-3.5" aria-hidden />
      {expired ? "Quote expired" : `${label} ${mm}:${ss}`}
    </span>
  );
}

export function PayeeName({ payee, sub = true }: { payee: Pick<Payee, "id" | "owner" | "kind" | "agent">; sub?: boolean }) {
  const { labelFor } = useSession();
  const label = labelFor(payee.id);
  const initials = label ? label.split(" ").map((w) => w[0]).join("").slice(0, 2) : `#${payee.id}`;
  return (
    <div className="flex items-center gap-3">
      <div className={cx("grid size-9 shrink-0 place-items-center rounded-full text-xs font-semibold", payee.kind === "agent" ? "bg-ink text-white" : "bg-canvas")}>
        {payee.kind === "agent" ? <Bot className="size-4" aria-hidden /> : initials}
      </div>
      <div className="min-w-0">
        <p className="truncate font-medium">{label ?? `Payee #${payee.id}`}</p>
        {sub && (
          <p className="truncate text-xs text-muted">
            {payee.kind === "agent" ? "Agent · owned by " : "Owner "}
            <Mono>{shortAddress(payee.owner)}</Mono>
          </p>
        )}
      </div>
    </div>
  );
}

export function SplitBar({ nairaBps }: { nairaBps: number }) {
  const naira = nairaBps / 100;
  return (
    <div className="w-36">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-canvas-deep">
        <div className="bg-gradient-brand" style={{ width: `${naira}%` }} />
      </div>
      <p className="mt-1 text-xs text-muted">
        {naira}% naira · {100 - naira}% USDC
      </p>
    </div>
  );
}

/** A Stellar transaction: a link to the explorer in live mode, plain in sample mode. */
export function TxLink({ hash, url }: { hash: string | null | undefined; url?: string | null | undefined }) {
  const { session } = useSession();
  if (!hash) return <span className="text-muted">Not yet</span>;
  const href = url && url !== "#" ? url : `https://stellar.expert/explorer/testnet/tx/${hash}`;
  if (session?.mode === "sample") {
    return (
      <span className="inline-flex items-center gap-1">
        <Mono>{shortAddress(hash, 6)}</Mono>
        <span className="rounded bg-canvas px-1 text-[0.65rem] text-muted">sample</span>
      </span>
    );
  }
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
      <Mono>{shortAddress(hash, 6)}</Mono>
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

export function AddressLine({ address }: { address: string }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      <Mono>{shortAddress(address, 6)}</Mono>
      <CopyButton value={address} label="Copy address" />
    </span>
  );
}

/** The rate receipt lines, the same on quotes, receipts and payslips. */
export function RateLines({ amountNgn, executedRate, referenceRate, referenceDate, gapBps, feeUsdc, payUsdc, totalUsdc }: {
  amountNgn: string;
  executedRate: string | null;
  referenceRate: string;
  referenceDate: string;
  gapBps: number | null;
  feeUsdc: string;
  payUsdc?: string;
  totalUsdc?: string;
}) {
  return (
    <dl className="divide-y divide-line/70">
      <Row label="Naira to the bank account" strong>
        {ngn(amountNgn)}
      </Row>
      {executedRate && <Row label="Our rate">₦{rate(executedRate)} per $</Row>}
      <Row label={`CBN official rate (${referenceDate})`}>₦{rate(referenceRate)} per $</Row>
      {gapBps !== null && (
        <Row label="Gap to the CBN rate">
          {gapBps} bps <span className="text-muted">({bps(gapBps)})</span>
        </Row>
      )}
      {payUsdc && <Row label="USDC for the naira">{usdc(payUsdc, true)}</Row>}
      <Row label="Payline fee, its own line">{usdc(feeUsdc, true)} USDC</Row>
      {totalUsdc && (
        <Row label="Total USDC" strong>
          {usdc(totalUsdc, true)}
        </Row>
      )}
    </dl>
  );
}

/** Signs a prepared transaction with the session's wallet and submits it. */
export function useSignAndSubmit() {
  const { source, sign } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function run(tx: PreparedTransaction): Promise<PreparedTransaction | null> {
    if (!source) return null;
    setBusy(tx.id);
    setError(null);
    try {
      const envelope = await sign(tx.xdr, tx.network_passphrase);
      return await source.submitTransaction(tx.id, envelope);
    } catch (e) {
      setError(errorMessage(e));
      return null;
    } finally {
      setBusy(null);
    }
  }
  return { run, busy, error };
}

export function SignerNote({ source }: { source: string }) {
  const { account, session } = useSession();
  const mismatch = session?.mode === "live" && account !== null && account !== source;
  return (
    <p className="text-xs text-muted">
      Signed by <Mono>{shortAddress(source, 6)}</Mono>
      {mismatch && <span className="text-warn"> · not the wallet you signed in with</span>}
    </p>
  );
}

export function SectionTitle({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h2 className="text-sm font-semibold uppercase tracking-[0.12em] text-muted">{children}</h2>
      {action}
    </div>
  );
}

export function InlineError({ message }: { message: string | null }) {
  return message ? <Notice tone="bad">{message}</Notice> : null;
}

export function formatDate(iso: string, withTime = true): string {
  const d = new Date(iso);
  return d.toLocaleString("en-GB", withTime ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", year: "numeric" });
}
