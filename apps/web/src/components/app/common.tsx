"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Bot, ExternalLink, RefreshCw, Timer } from "lucide-react";
import { Button, Card, CopyButton, cx, Mono, Notice, Skeleton } from "../ui";
import { useData, useSession } from "@/lib/session";
import { shortAddress } from "@/lib/money";
import { API_URL, DEV_BUILD, errorMessage, isForbidden } from "@/lib/source";
export { RateLines } from "./rate-lines";
import { StillWaitingError, txFailureMessage, txOutcome, waitForTransaction } from "@/lib/tx";
import { SETTLEMENT_LABEL, type Payee, type PreparedTransaction, type Treasury } from "@/lib/types";

export function ErrorPanel({ error, retry }: { error: unknown; retry?: () => void }) {
  const message = errorMessage(error);
  const unreachable = message.startsWith("Can't reach");
  return (
    <Card className="p-6">
      <div className="flex items-start gap-3">
        <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warn" aria-hidden />
        <div className="flex-1">
          <p className="font-medium">{unreachable ? "The PayLine API isn't answering" : "That didn't load"}</p>
          <p className="mt-1 text-sm text-muted">{message}</p>
          {unreachable && DEV_BUILD && (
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

/** A quiet line when a refresh failed but the last good data is still on screen. */
export function RefreshNote({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p role="status" className="flex items-center gap-2 rounded-2xl bg-warn-soft px-4 py-2.5 text-sm text-warn">
      <RefreshCw className="size-3.5 shrink-0 animate-spin [animation-duration:2s]" aria-hidden />
      Couldn&apos;t refresh ({errorMessage(error)}). Showing the last update and retrying.
    </p>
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
        <div className="bg-teal" style={{ width: `${naira}%` }} />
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

/**
 * Signs a prepared transaction with the session's wallet and submits it.
 * `run` resolves to the transaction only once Stellar says it succeeded;
 * a failed or expired one sets `error` in plain words, and a pending one is
 * followed (with `waiting` set) until it is final.
 */
export function useSignAndSubmit() {
  const { source, approve } = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(tx: PreparedTransaction): Promise<PreparedTransaction | null> {
    if (!source) return null;
    setBusy(tx.id);
    setError(null);
    try {
      let result = await source.submitTransaction(tx.id, await approve(tx));
      if (txOutcome(result) === "waiting") {
        setWaiting(true);
        result = await waitForTransaction((id) => source.transaction(id), result);
      }
      if (txOutcome(result) === "succeeded") return result;
      setError(txFailureMessage(result));
      return null;
    } catch (e) {
      setError(e instanceof StillWaitingError ? e.message : errorMessage(e));
      return null;
    } finally {
      setWaiting(false);
      setBusy(null);
    }
  }
  return { run, busy, waiting, error };
}

/** "Waiting for Stellar…" while a submitted transaction is pending, and the signer's error once it is final. */
export function SignerFeedback({ signer, error }: { signer: { waiting: boolean; error: string | null }; error?: string | null }) {
  return (
    <>
      {signer.waiting && <Notice tone="info">Waiting for Stellar to confirm it… This usually takes a few seconds.</Notice>}
      <InlineError message={error ?? signer.error} />
    </>
  );
}

const PASSKEY_TREASURY =
  "Your passkey wallet can't sign this. It signs only its own steps, such as your pay settings, and this transaction must be signed by its source account. Sign in with that account's own wallet (Freighter) to approve it.";

/**
 * What the sign button says for the session's wallet, and why it can't sign
 * `tx` at all: a passkey wallet (C…) signs authorization entries only, never a
 * whole transaction, so treasury and admin steps need their own wallet.
 */
export function useSignerFor(tx?: Pick<PreparedTransaction, "sign_with"> | null): { label: string; blocked: string | null } {
  const { session, account } = useSession();
  if (session?.mode !== "live") return { label: "Sign (sample)", blocked: null };
  if (!account) return { label: "Sign", blocked: "Link a Stellar wallet first. Approving money always needs your wallet's signature." };
  const passkey = account.startsWith("C");
  if (passkey && tx && tx.sign_with !== "auth_entries") return { label: "Approve with passkey", blocked: PASSKEY_TREASURY };
  return { label: passkey ? "Approve with passkey" : "Sign in Freighter", blocked: null };
}

/**
 * The sign verb for an action that hasn't prepared its transaction yet.
 * `transaction` steps (invites, payroll) are signed by a G… account's wallet;
 * `own` steps (a payee's own destination) can also be approved by a passkey.
 */
export function useSignVerb(kind: "transaction" | "own"): string {
  const { session, account } = useSession();
  if (session?.mode !== "live") return "sample";
  if (account?.startsWith("C")) return kind === "own" ? "approve with passkey" : "sign with your Stellar wallet";
  return "sign in Freighter";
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

/** How a payout settles: the live label on testnet, and a plain "nothing settles" in sample mode. */
export function SettlementLine({ className }: { className?: string }) {
  const { session } = useSession();
  return (
    <p className={cx("flex items-center gap-1.5 text-xs text-muted", className)}>
      <span className={cx("size-1.5 shrink-0 rounded-full", session?.mode === "sample" ? "bg-warn" : "bg-teal")} aria-hidden />
      {session?.mode === "sample" ? "Sample data · nothing settles on Stellar and no bank is paid" : SETTLEMENT_LABEL}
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

/**
 * The registry's treasury when this account is the employer, null when it
 * isn't. The API answers `forbidden` to everyone but the organization that
 * holds the treasury account, which is the normal case for a payee.
 */
export function useEmployer() {
  return useData(async (s): Promise<{ treasury: Treasury | null }> => {
    try {
      return { treasury: await s.treasury() };
    } catch (error) {
      if (isForbidden(error)) return { treasury: null };
      throw error;
    }
  });
}

/**
 * A destructive action that asks once more in place: the first press shows
 * what will happen and a confirm button; nothing runs until that is pressed.
 */
export function ConfirmButton({ label, confirm, warning, busy, onConfirm }: { label: string; confirm: string; warning: string; busy: boolean; onConfirm: () => void }) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button variant="danger" size="sm" busy={busy} onClick={() => setAsking(true)}>
        {label}
      </Button>
    );
  }
  return (
    <span className="inline-flex flex-wrap items-center justify-end gap-2" role="group" aria-label={warning}>
      <span className="text-xs text-bad">{warning}</span>
      <Button
        variant="danger"
        size="sm"
        busy={busy}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        {confirm}
      </Button>
      <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>
        Cancel
      </Button>
    </span>
  );
}
