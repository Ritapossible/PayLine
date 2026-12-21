"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, CircleAlert, Loader2, Radio, RotateCcw, Zap } from "lucide-react";
import { Badge, Button, Card, Field, Input, Notice, cx } from "@/components/ui";
import { ngn, shortAddress } from "@/lib/money";
import { isFinished, liveSteps, problemText, type LiveStep } from "@/lib/live-demo/steps";
import type { Payout } from "@/lib/types";

const STORAGE_KEY = "payline-live-demo-v1";
const POLL_MS = 4_000;
/** Stop following a payout after this long; a bank payout that takes longer needs a person, not a spinner. */
const FOLLOW_MAX_MS = 15 * 60_000;
const EXPLORER = "https://stellar.expert/explorer/testnet";

interface LiveStatus {
  enabled: boolean;
  reason: string | null;
  message: string | null;
  settlement: string;
  limits?: { min_amount_ngn: number; max_amount_ngn: number; max_usdc: string };
  bank?: { bank_code: string; account_masked: string };
  payer?: string;
  /** Short-lived; the send route asks for it. */
  token?: string | null;
}

async function readStatus(): Promise<LiveStatus> {
  try {
    const body = await readJson<LiveStatus>(await fetch("/api/demo/live", { cache: "no-store" }));
    return body.enabled === undefined ? { enabled: false, reason: "unreachable", message: null, settlement: "" } : body;
  } catch {
    return { enabled: false, reason: "unreachable", message: null, settlement: "" };
  }
}

type ApiFailure = { error?: { code?: string; message?: string } };

async function readJson<T>(res: Response): Promise<T & ApiFailure> {
  try {
    return (await res.json()) as T & ApiFailure;
  } catch {
    return {} as T & ApiFailure;
  }
}

function StepRow({ step }: { step: LiveStep }) {
  const href = step.href ?? (step.tx ? `${EXPLORER}/tx/${step.tx}` : undefined);
  return (
    <li className="flex gap-3">
      <span
        className={cx(
          "mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border",
          step.state === "done" && "border-ok bg-ok text-white",
          step.state === "active" && "border-ink",
          step.state === "waiting" && "border-line-strong text-muted",
          step.state === "failed" && "border-bad bg-bad text-white",
        )}
        aria-hidden
      >
        {step.state === "done" ? <Check className="size-3.5" /> : step.state === "active" ? <Loader2 className="size-3.5 animate-spin" /> : step.state === "failed" ? <CircleAlert className="size-3.5" /> : null}
      </span>
      <div className="min-w-0">
        <p className={cx("text-sm font-medium", step.state === "waiting" && "text-muted")}>{step.title}</p>
        <p className="text-xs text-muted">{step.detail}</p>
        {href && step.tx && (
          <a href={href} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 font-mono text-xs underline-offset-4 hover:underline">
            {shortAddress(step.tx, 6)} <ArrowUpRight className="size-3" aria-hidden />
          </a>
        )}
      </div>
    </li>
  );
}

/**
 * The live testnet step on /demo. When the hosted API and the demo wallet are
 * set up (see DEPLOY.md, "Live demo"), a visitor sends a small naira payout to
 * a sandbox bank account: the demo wallet pays over x402 in test USDC, the
 * PayLine contract writes the receipt, and the sandbox bank is paid. Until
 * then it says the step turns on once the back end is hosted.
 */
export function LiveDemo() {
  const [status, setStatus] = useState<LiveStatus | null>(null);
  const [amount, setAmount] = useState("1500");
  const [payout, setPayout] = useState<Payout | null>(null);
  const [paymentTx, setPaymentTx] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [stalled, setStalled] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    let live = true;
    void readStatus().then((body) => {
      if (!live) return;
      setStatus(body);
      if (body.limits) setAmount(String(Math.min(Math.max(1500, body.limits.min_amount_ngn), body.limits.max_amount_ngn)));
    });
    return () => {
      live = false;
    };
  }, []);

  const follow = useCallback((id: string) => {
    if (timer.current) clearTimeout(timer.current);
    setStalled(false);
    const until = Date.now() + FOLLOW_MAX_MS;
    const tick = async () => {
      try {
        const res = await fetch(`/api/demo/live/payouts/${encodeURIComponent(id)}`, { cache: "no-store" });
        const body = await readJson<{ payout?: Payout }>(res);
        if (res.status === 404 || res.status === 400) {
          window.localStorage.removeItem(STORAGE_KEY);
          setPayout(null);
          return;
        }
        if (body.payout) {
          setPayout(body.payout);
          if (isFinished(body.payout)) return;
        }
      } catch {
        // A missed poll is fine; try again on the next tick.
      }
      if (Date.now() >= until) {
        setStalled(true);
        return;
      }
      timer.current = setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
  }, []);

  // Pick up a payout started before a reload.
  useEffect(() => {
    if (!status?.enabled) return;
    try {
      const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as { id?: string; paymentTx?: string | null } | null;
      if (saved?.id) {
        setPaymentTx(saved.paymentTx ?? null);
        follow(saved.id);
      }
    } catch {
      window.localStorage.removeItem(STORAGE_KEY);
    }
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [status?.enabled, follow]);

  async function send() {
    if (!status?.limits) return;
    const whole = Number(amount.replace(/,/g, "").trim());
    if (!Number.isInteger(whole) || whole < status.limits.min_amount_ngn || whole > status.limits.max_amount_ngn) {
      setError(`Pick a whole naira amount from ${ngn(String(status.limits.min_amount_ngn))} to ${ngn(String(status.limits.max_amount_ngn))}.`);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const post = (token: string | null | undefined) =>
        fetch("/api/demo/live/payouts", {
          method: "POST",
          headers: { "content-type": "application/json", ...(token ? { "x-live-demo-token": token } : {}) },
          body: JSON.stringify({ amount_ngn: whole }),
        });
      let res = await post(status.token);
      let body = await readJson<{ payout?: Payout; payment_tx?: string | null }>(res);
      if (res.status === 403 && body.error?.code === "token_expired") {
        // The page sat open past the token's ten minutes: get a fresh one and try once more.
        const fresh = await readStatus();
        setStatus(fresh);
        res = await post(fresh.token);
        body = await readJson<{ payout?: Payout; payment_tx?: string | null }>(res);
      }
      if (res.status !== 201 || !body.payout) {
        setError(body.error?.message ?? "The live payout couldn't start.");
      } else {
        setPayout(body.payout);
        setPaymentTx(body.payment_tx ?? null);
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: body.payout.id, paymentTx: body.payment_tx ?? null }));
        follow(body.payout.id);
      }
    } catch {
      setError("The live payout couldn't start. Check your connection and try again.");
    }
    setBusy(false);
  }

  function reset() {
    if (timer.current) clearTimeout(timer.current);
    setStalled(false);
    window.localStorage.removeItem(STORAGE_KEY);
    setPayout(null);
    setPaymentTx(null);
    setError(null);
  }

  const steps = payout ? liveSteps(payout).map((step) => (step.key === "paid" && !step.tx && paymentTx ? { ...step, tx: paymentTx } : step)) : null;
  const problem = payout ? problemText(payout) : null;
  const done = payout ? isFinished(payout) : false;

  return (
    <Card className="p-6 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-lg font-semibold">
          <Radio className="size-5" aria-hidden /> Send a real testnet payout
        </p>
        {status === null ? (
          <Badge>Checking</Badge>
        ) : status.enabled ? (
          <Badge tone="ok" dot>
            Live on Stellar testnet
          </Badge>
        ) : (
          <Badge tone="neutral">Not live yet</Badge>
        )}
      </div>
      <p className="mt-2 text-sm text-muted">
        A demo wallet pays PayLine in test USDC over x402, the PayLine contract writes the receipt on Stellar testnet, and a sandbox bank account gets the naira. Every step links to the chain.
      </p>

      {status && !status.enabled && (
        <div className="mt-5">
          <Notice tone="info">
            {status.reason === "api_down"
              ? "The PayLine API isn't answering right now, so the live step is paused. The sample walk-through above still works."
              : "This step turns on once the PayLine back end is hosted. Until then, the sample walk-through above shows every step with sample data."}
          </Notice>
        </div>
      )}

      {status?.enabled && status.limits && !payout && (
        <div className="mt-5 flex flex-wrap items-end gap-3">
          <div className="w-44">
            <Field label="Amount in naira">
              <Input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="numeric" className="font-mono" />
            </Field>
          </div>
          <Button onClick={() => void send()} busy={busy}>
            <Zap className="size-4" aria-hidden /> Send it on testnet
          </Button>
          <p className="w-full text-xs text-muted">
            {ngn(String(status.limits.min_amount_ngn))} to {ngn(String(status.limits.max_amount_ngn))}, paid to sandbox account {status.bank?.account_masked}. Test money only; nothing real moves.
          </p>
        </div>
      )}

      {error && (
        <div className="mt-4">
          <Notice tone="bad">{error}</Notice>
        </div>
      )}

      {payout && steps && (
        <div className="mt-6">
          <ol className="space-y-4">
            {steps.map((step) => (
              <StepRow key={step.key} step={step} />
            ))}
          </ol>
          {problem && (
            <div className="mt-5">
              <Notice tone="warn">{problem}</Notice>
            </div>
          )}
          {stalled && !done && (
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <Notice tone="info">Stopped checking after 15 minutes. The payout may still finish: check again, or follow its receipt on stellar.expert.</Notice>
              <Button variant="secondary" size="sm" onClick={() => follow(payout.id)}>
                Check again
              </Button>
            </div>
          )}
          <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-line pt-5 text-xs text-muted">
            <span className="font-mono">{payout.id}</span>
            {payout.receipt && (
              <a href={payout.receipt.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
                Receipt on stellar.expert <ArrowUpRight className="size-3" aria-hidden />
              </a>
            )}
            {done && (
              <Button variant="secondary" size="sm" onClick={reset} className="ml-auto">
                <RotateCcw className="size-3.5" aria-hidden /> Send another
              </Button>
            )}
          </div>
        </div>
      )}

      <p className="mt-6 text-xs text-muted">{status?.settlement || "Live Stellar Testnet settlement · sandbox bank payout"}</p>
    </Card>
  );
}
