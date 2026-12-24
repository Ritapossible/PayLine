"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, CheckCircle2, Circle, Loader2 } from "lucide-react";
import { Badge, Button, Card, Field, Input, Mono, Notice, PageHeader, Select } from "@/components/ui";
import { EVM_CHAINS, connect, injectedWallet, sendAndWait, switchChain, usdcBalance } from "@/lib/evm";
import { shortAddress } from "@/lib/money";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import type { FundingIntent, SourceChain } from "@/lib/types";

const ACTIVE = "payline:funding";
type Stage = "idle" | "connecting" | "preparing" | "approving" | "burning" | "linking";

const STATUS: Record<FundingIntent["status"], { label: string; tone: "info" | "ok" | "bad" | "neutral" }> = {
  pending: { label: "Waiting for Circle", tone: "info" },
  attested: { label: "Arriving on Stellar", tone: "info" },
  received: { label: "Received", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
};

export default function FundPage() {
  const { source, session } = useSession();
  const [chain, setChain] = useState<SourceChain>("base_sepolia");
  const [amount, setAmount] = useState("5");
  const [account, setAccount] = useState<string | null>(null);
  const [balance, setBalance] = useState<string | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState<string | null>(null);
  const [intent, setIntent] = useState<FundingIntent | null>(null);
  const history = useData((s) => s.fundings());
  const c = EVM_CHAINS[chain];
  const [hasWallet, setHasWallet] = useState(true);
  useEffect(() => setHasWallet(injectedWallet() !== null), []);

  // Pick up a transfer that was still on its way when the page was left.
  useEffect(() => {
    const id = typeof window === "undefined" ? null : window.localStorage.getItem(ACTIVE);
    if (id && source && !intent) source.funding(id).then(setIntent, () => window.localStorage.removeItem(ACTIVE));
  }, [source, intent]);

  // Circle takes about 20 minutes to attest a burn; check every 15 seconds until it lands or fails.
  const reloadHistory = history.reload;
  useEffect(() => {
    if (!source || !intent || !intent.burn_tx_hash || intent.status === "received" || intent.status === "failed") return;
    const t = setInterval(() => {
      source.funding(intent.id).then((next) => {
        setIntent(next);
        if (next.status === "received" || next.status === "failed") {
          window.localStorage.removeItem(ACTIVE);
          window.dispatchEvent(new Event("payline:balances-changed"));
          reloadHistory();
        }
      }, () => undefined);
    }, 15_000);
    return () => clearInterval(t);
  }, [source, intent, reloadHistory]);

  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  async function retry(id: string) {
    if (!source || retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      const next = await source.retryFunding(id);
      setIntent(next);
      window.localStorage.setItem(ACTIVE, next.id);
      reloadHistory();
    } catch (e) {
      setRetryError(errorMessage(e));
    } finally {
      setRetrying(false);
    }
  }

  const connectWallet = useCallback(async () => {
    const wallet = injectedWallet();
    if (!wallet) return setHasWallet(false);
    setError(null);
    setStage("connecting");
    try {
      const from = await connect(wallet);
      await switchChain(wallet, c);
      setAccount(from);
      setBalance(await usdcBalance(wallet, c, from));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStage("idle");
    }
  }, [c]);

  async function send() {
    const wallet = injectedWallet();
    if (!wallet || !account || !source) return;
    setError(null);
    try {
      setStage("connecting");
      await switchChain(wallet, c);
      setStage("preparing");
      const made = await source.createFunding({ sourceChain: chain, amountUsdc: amount.trim(), reference: `web-${Date.now().toString(36)}` });
      setIntent(made);
      window.localStorage.setItem(ACTIVE, made.id);
      const [approve, burn] = made.burn.transactions;
      if (!approve || !burn) throw new Error("The API prepared no transactions.");
      setStage("approving");
      await sendAndWait(wallet, account, approve);
      setStage("burning");
      const hash = await sendAndWait(wallet, account, burn);
      setStage("linking");
      setIntent(await source.linkFundingBurn(made.id, hash));
      setBalance(await usdcBalance(wallet, c, account));
      history.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStage("idle");
    }
  }

  const busy = stage !== "idle";
  const sample = session?.mode === "sample";
  const steps: { label: string; done: boolean; active: boolean }[] = intent
    ? [
        { label: `Approve USDC on ${c.name}`, done: stage === "burning" || stage === "linking" || !!intent.burn_tx_hash, active: stage === "approving" },
        { label: `Burn on ${c.name} (Circle CCTP)`, done: !!intent.burn_tx_hash, active: stage === "burning" || stage === "linking" },
        { label: "Circle attests the burn (about 20 minutes)", done: intent.status === "attested" || intent.status === "received", active: !!intent.burn_tx_hash && intent.status === "pending" },
        { label: "USDC minted on Stellar", done: intent.status === "received", active: intent.status === "attested" },
      ]
    : [];

  return (
    <div className="space-y-8">
      <PageHeader title="Add USDC from Base" description="Move test USDC from Base or Ethereum to Stellar with Circle CCTP." />

      <div className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <Card className="p-5 sm:p-6">
          {sample ? (
            <Notice tone="info">Sign in to move real test USDC. Sample mode has no wallet.</Notice>
          ) : !hasWallet ? (
            <div className="space-y-3 text-sm">
              <Notice tone="warn">No EVM wallet found in this browser.</Notice>
              <p className="text-muted">On a phone, open this page inside the MetaMask app&apos;s browser. On a computer, install MetaMask or Coinbase Wallet.</p>
            </div>
          ) : (
            <div className="space-y-5">
              <Field label="From">
                <Select value={chain} onChange={(e) => { setChain(e.target.value as SourceChain); setBalance(null); }} disabled={busy}>
                  {Object.entries(EVM_CHAINS).map(([id, ch]) => (
                    <option key={id} value={id}>
                      {ch.name}
                    </option>
                  ))}
                </Select>
              </Field>

              {!account ? (
                <Button className="w-full" size="lg" onClick={() => void connectWallet()} busy={stage === "connecting"}>
                  Connect wallet
                </Button>
              ) : (
                <>
                  <p className="text-sm text-muted">
                    Wallet <Mono>{shortAddress(account, 6)}</Mono> · {balance ?? "…"} USDC on {c.name}
                  </p>
                  <Field label="Amount (USDC)" hint="At least 1 USDC. Circle keeps a tiny fee.">
                    <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} />
                  </Field>
                  <Button className="w-full" size="lg" onClick={() => void send()} busy={busy} disabled={busy || !(Number(amount) >= 1)}>
                    Send to Stellar
                  </Button>
                  <p className="text-xs text-muted">Your wallet asks you to confirm twice: approve, then send.</p>
                </>
              )}
              {error && <Notice tone="bad">{error}</Notice>}
            </div>
          )}
        </Card>

        <Card className="p-5 sm:p-6">
          {intent ? (
            <div>
              <div className="flex items-center justify-between gap-3">
                <p className="font-medium">{intent.amount_usdc} USDC</p>
                <Badge tone={STATUS[intent.status].tone} dot>
                  {STATUS[intent.status].label}
                </Badge>
              </div>
              <p className="mt-1 text-sm text-muted">
                Lands in <Mono>{shortAddress(intent.treasury, 6)}</Mono>
              </p>
              <ol className="mt-5 space-y-3">
                {steps.map((s) => (
                  <li key={s.label} className="flex items-center gap-3 text-sm">
                    {s.done ? <CheckCircle2 className="size-4 text-ok" aria-hidden /> : s.active ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Circle className="size-4 text-faint" aria-hidden />}
                    <span className={s.done || s.active ? "" : "text-muted"}>{s.label}</span>
                  </li>
                ))}
              </ol>
              <div className="mt-5 flex flex-col gap-2 text-sm">
                {intent.burn_tx_url && <ProofLink href={intent.burn_tx_url}>Burn on {c.name}</ProofLink>}
                {intent.receive_tx_url && <ProofLink href={intent.receive_tx_url}>Received on Stellar</ProofLink>}
              </div>
              {intent.failure && <div className="mt-4"><Notice tone="bad">{intent.failure.message}</Notice></div>}
              {intent.failure?.code === "receive_refused" && (
                <div className="mt-3">
                  <Button size="sm" onClick={() => void retry(intent.id)} busy={retrying}>
                    Try again
                  </Button>
                  {retryError && <p className="mt-2 text-sm text-bad">{retryError}</p>}
                </div>
              )}
              {intent.burn_tx_hash && intent.status === "pending" && <p className="mt-4 text-xs text-muted">You can leave this page. It keeps going and shows here when you come back.</p>}
            </div>
          ) : (
            <div className="space-y-3 text-sm">
              <p className="font-medium">Need test funds on {c.name}?</p>
              <ProofLink href={c.usdcFaucet}>Get test USDC (Circle faucet)</ProofLink>
              <ProofLink href={c.gasFaucet}>Get test ETH for gas</ProofLink>
              <p className="text-muted">USDC lands in your passkey wallet, or in the treasury if you run payroll.</p>
            </div>
          )}
        </Card>
      </div>

      {history.data && history.data.length > 0 && (
        <div>
          <p className="mb-3 text-sm font-medium text-muted">Past transfers</p>
          <Card className="divide-y divide-line">
            {history.data.slice(0, 10).map((f) => (
              <button key={f.id} type="button" onClick={() => setIntent(f)} className="flex w-full items-center justify-between gap-3 p-4 text-left text-sm hover:bg-canvas">
                <span>
                  {f.amount_usdc} USDC <span className="text-muted">from {EVM_CHAINS[f.source_chain].name}</span>
                </span>
                <Badge tone={STATUS[f.status].tone} dot>
                  {STATUS[f.status].label}
                </Badge>
              </button>
            ))}
          </Card>
        </div>
      )}
    </div>
  );
}

function ProofLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
      {children} <ArrowUpRight className="size-3.5" aria-hidden />
    </a>
  );
}
