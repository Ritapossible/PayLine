"use client";

import { useState, type ReactNode } from "react";
import { ArrowUpRight, Check, CircleAlert, Loader2, Play, ShieldCheck, Terminal } from "lucide-react";
import { MarketingNav } from "@/components/marketing/nav";
import { Section, SectionIntro, SiteFooter } from "@/components/marketing/blocks";
import { Badge, Button, Card, CopyButton, Eyebrow, Mono, Notice, cx } from "@/components/ui";
import { ATTACKS, BANK_PROOF, contractUrl, FLOWS, REGISTRY, txUrl, type Attack, type EvidenceLink } from "@/lib/judge/evidence";
import { TAMPER_TEXT, TAMPERS, type Tamper, type ZkCheckResult } from "@/lib/judge/zk-check";
import type { AgentCapResult } from "@/lib/judge/agent-cap";
import type { ReservesResult } from "@/lib/judge/reserves";
import type { BankProofResult } from "@/lib/judge/bank-proof";
import { SETTLEMENT_LABEL } from "@/lib/types";
import { LiveDemo } from "../demo/live-demo";

type Failure = { error?: { code?: string; message?: string } };
type Check<T> = { state: "idle" } | { state: "running" } | { state: "done"; result: T } | { state: "failed"; message: string } | { state: "unavailable"; message: string };

async function getJson<T>(res: Response): Promise<T & Failure> {
  try {
    return (await res.json()) as T & Failure;
  } catch {
    return {} as T & Failure;
  }
}

async function runZk(tamper: Tamper): Promise<Check<ZkCheckResult>> {
  try {
    const res = await fetch(`/api/judge/zk-check?tamper=${tamper}`, { cache: "no-store" });
    const body = await getJson<ZkCheckResult>(res);
    if (!res.ok) return { state: "failed", message: body.error?.message ?? `The check answered ${res.status}.` };
    return { state: "done", result: body };
  } catch {
    return { state: "failed", message: "Couldn't reach the check. Is the network up?" };
  }
}

async function runCap(): Promise<Check<AgentCapResult>> {
  try {
    const res = await fetch("/api/judge/agent-cap", { method: "POST", cache: "no-store" });
    const body = await getJson<AgentCapResult>(res);
    // Not hosted yet is not a failed check: nothing was asked, so nothing was refused or let through.
    if (res.status === 503) return { state: "unavailable", message: body.error?.message ?? "The hosted API isn't connected yet." };
    if (!res.ok) return { state: "failed", message: body.error?.message ?? `The check answered ${res.status}.` };
    return { state: "done", result: body };
  } catch {
    return { state: "failed", message: "Couldn't reach the check. Is the network up?" };
  }
}

async function runReserves(): Promise<Check<ReservesResult>> {
  try {
    const res = await fetch("/api/judge/reserves", { cache: "no-store" });
    const body = await getJson<ReservesResult>(res);
    if (!res.ok) return { state: "failed", message: body.error?.message ?? `The check answered ${res.status}.` };
    return { state: "done", result: body };
  } catch {
    return { state: "failed", message: "Couldn't reach the check. Is the network up?" };
  }
}

async function runBankProof(): Promise<Check<BankProofResult>> {
  try {
    const res = await fetch("/api/judge/bank-proof", { cache: "no-store" });
    const body = await getJson<BankProofResult>(res);
    if (!res.ok) return { state: "failed", message: body.error?.message ?? `The check answered ${res.status}.` };
    return { state: "done", result: body };
  } catch {
    return { state: "failed", message: "Couldn't reach the check. Is the network up?" };
  }
}

const idleZk = () => Object.fromEntries(TAMPERS.map((t) => [t, { state: "idle" }])) as Record<Tamper, Check<ZkCheckResult>>;

function Mark({ ok, running }: { ok: boolean | null; running?: boolean }) {
  return (
    <span
      className={cx(
        "grid size-6 shrink-0 place-items-center rounded-full border",
        running && "border-ink",
        ok === true && "border-ok bg-ok text-white",
        ok === false && "border-bad bg-bad text-white",
        ok === null && !running && "border-line-strong",
      )}
      aria-hidden
    >
      {running ? <Loader2 className="size-3.5 animate-spin" /> : ok === true ? <Check className="size-3.5" /> : ok === false ? <CircleAlert className="size-3.5" /> : null}
    </span>
  );
}

function CommandLine({ command }: { command: string }) {
  return (
    <div className="flex items-center gap-2 rounded-xl bg-canvas px-3 py-2">
      <Terminal className="size-3.5 shrink-0 text-muted" aria-hidden />
      <Mono className="min-w-0 flex-1 truncate">{command}</Mono>
      <CopyButton value={command} label={`Copy ${command}`} />
    </div>
  );
}

function ZkPanel({ checks }: { checks: Record<Tamper, Check<ZkCheckResult>> }) {
  return (
    <ul className="mt-4 space-y-2.5">
      {TAMPERS.map((t) => {
        const c = checks[t];
        // The untouched proof should verify; every tampered one should be refused.
        const expected = t === "none";
        const ok = c.state === "done" ? c.result.verified === expected : c.state === "failed" ? false : null;
        return (
          <li key={t} className="flex items-start gap-3 text-sm">
            <Mark ok={ok} running={c.state === "running"} />
            <div className="min-w-0">
              <p>{TAMPER_TEXT[t]}</p>
              <p className="text-xs text-muted">
                {c.state === "done"
                  ? `verify_receipt_proof returned ${c.result.verified ? "true" : "false"} at ledger ${c.result.latestLedger.toLocaleString("en")}`
                  : c.state === "failed"
                    ? c.message
                    : expected
                      ? "Expect true"
                      : "Expect false"}
              </p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function CapPanel({ check }: { check: Check<AgentCapResult> }) {
  const ok = check.state === "done" ? check.result.state === "refused" : check.state === "failed" ? false : null;
  return (
    <div className="mt-4 flex items-start gap-3 text-sm">
      <Mark ok={ok} running={check.state === "running"} />
      <div className="min-w-0">
        <p>Ask the hosted API for an x402 payout of ₦50,000.01</p>
        <p className="text-xs text-muted">
          {check.state === "done"
            ? check.result.state === "refused"
              ? `Refused with ${check.result.status} ${check.result.code}: ${check.result.message}`
              : `Unexpected answer: ${check.result.status} ${check.result.code ?? ""} ${check.result.message}`
            : check.state === "failed" || check.state === "unavailable"
              ? check.message
              : "Expect 422 over_payment_limit, before any quote or payment"}
        </p>
      </div>
    </div>
  );
}

function Figure({ label, value, note }: { label: string; value: string; note?: string | undefined }) {
  return (
    <div className="rounded-xl bg-canvas px-4 py-3">
      <p className="text-xs text-muted">{label}</p>
      <p className="mt-1 font-mono text-sm">{value}</p>
      {note && <p className="mt-0.5 text-xs text-muted">{note}</p>}
    </div>
  );
}

const shortTime = (iso: string) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

function ReservesPanel({ check, onRun }: { check: Check<ReservesResult>; onRun: () => void }) {
  const r = check.state === "done" ? check.result : null;
  return (
    <Card className="p-6 lg:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Mark ok={r ? r.covered : check.state === "failed" ? false : null} running={check.state === "running"} />
          <p className="font-medium">
            {r
              ? r.covered
                ? "The anchor's balance is at least what it owes (not ring-fenced)"
                : "The anchor's balance is below what it owes"
              : "Is the anchor's balance at least what it owes?"}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={onRun} busy={check.state === "running"} disabled={check.state === "running"}>
          <Play className="size-3.5" aria-hidden /> Read it now
        </Button>
      </div>
      {check.state === "failed" && <p className="mt-3 text-sm text-bad">{check.message}</p>}
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Figure label="Anchor's whole balance" value={r ? `${r.heldUsdc} USDC` : "…"} />
        <Figure label="Owed on open receipts" value={r ? `${r.owedUsdc} USDC` : "…"} note={r ? `₦${r.owedNgn} across ${r.openReceipts} open ${r.openReceipts === 1 ? "receipt" : "receipts"}` : undefined} />
        <Figure
          label="Oracle rate, naira per USDC"
          value={r ? (r.oracle.available ? r.oracle.rate : "unavailable") : "…"}
          note={r ? (r.oracle.available ? `NGN price ${shortTime(r.oracle.ngnPriceAt)}, USDC price ${shortTime(r.oracle.usdcPriceAt)}` : `Naira legs pause: ${r.oracle.reason}`) : undefined}
        />
        <Figure label="Read at ledger" value={r ? r.latestLedger.toLocaleString("en") : "…"} note={r ? shortTime(r.checkedAt) : undefined} />
      </div>
      <p className="mt-5 text-sm text-muted">
        The contract adds a naira leg to what is owed when it writes the receipt and removes it when the bank pays or the USDC is refunded, so the figure cannot be edited by the anchor. This is a floor, not ring-fenced reserves: the balance is all the USDC the anchor account holds, its fees and float included, so it does not show that USDC is set aside for these payouts.
      </p>
      <p className="mt-3 text-sm text-muted">
        Every naira receipt must also sit within 5% of the oracle rate, both the CBN reference and the quote, or the contract refuses it. USDC in dollars comes from Reflector, which PayLine does not control. No public Stellar oracle carries the naira yet, so the naira price is PayLine&apos;s own feed: a separate publisher service with its own key, apart from the anchor, writes the average of CoinGecko and Coinbase, and only when the two agree within 1.5%. An independent naira oracle is needed before mainnet.
      </p>
    </Card>
  );
}

function BankProofPanel({ check, onRun }: { check: Check<BankProofResult>; onRun: () => void }) {
  const r = check.state === "done" ? check.result : null;
  return (
    <Card className="p-6 lg:p-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Mark ok={r ? r.amountsMatch : check.state === "failed" ? false : null} running={check.state === "running"} />
          <p className="font-medium">
            {r
              ? r.amountsMatch
                ? `Nomba accepted ₦${r.provedNgn} for ${r.payout}, proved with zkTLS and checked on chain`
                : "The proved amount differs from the receipt"
              : "Did the bank really accept the transfer the receipt paid for?"}
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={onRun} busy={check.state === "running"} disabled={check.state === "running"}>
          <Play className="size-3.5" aria-hidden /> Read it now
        </Button>
      </div>
      {check.state === "failed" && <p className="mt-3 text-sm text-bad">{check.message}</p>}
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Figure label="Nomba answered" value={r ? `${r.code} ${r.description}` : "…"} note={r ? `status ${r.status}` : undefined} />
        <Figure label="Proved amount" value={r ? `₦${r.provedNgn}` : "…"} note={r ? `receipt says ₦${r.receiptNgn}` : undefined} />
        <Figure label="Signed by" value={r ? `${r.attestor.slice(0, 10)}…` : "…"} note={r ? `Reclaim attestor, seen ${shortTime(r.observedAt)}` : undefined} />
        <Figure label="Read at ledger" value={r ? r.latestLedger.toLocaleString("en") : "…"} note={r ? `proved at ledger ${r.provedAtLedger.toLocaleString("en")}` : undefined} />
      </div>
      {r && (
        <p className="mt-4 flex min-w-0 items-center gap-1 text-sm text-muted">
          Transfer <Mono className="truncate text-xs">{r.transferId}</Mono>
          <CopyButton value={r.transferId} label="Copy the Nomba transfer id" />
        </p>
      )}
      <p className="mt-5 text-sm text-muted">
        The anchor sends the Nomba transfer through Reclaim&apos;s zkTLS attestor, which sees the encrypted session and signs what Nomba answered. payline_bank_proof rebuilds the request from the on-chain receipt (the reference <Mono>{BANK_PROOF.transferRef}</Mono> and the naira amount), checks the attestor&apos;s signature, and only then stores the proof. The account number stays out of the claim. This proves the sandbox bank accepted the transfer, not that it settled; the Nomba sandbox never reports a final status.
      </p>
      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <a href={txUrl(BANK_PROOF.proveTx)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
          prove_transfer transaction <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
        <a href={contractUrl(BANK_PROOF.contractId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
          payline_bank_proof <Mono>{BANK_PROOF.contractId.slice(0, 8)}…</Mono> <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </div>
    </Card>
  );
}

function AttackCard({ attack, n, children, onRun, busy }: { attack: Attack; n: number; children?: ReactNode; onRun?: () => void; busy?: boolean }) {
  return (
    <Card className="flex flex-col p-6">
      <div className="flex items-center justify-between gap-3">
        <Badge tone="dark">Attack {n}</Badge>
        <Badge tone={attack.check === "live" ? "info" : "neutral"} dot>
          {attack.check === "live" ? "Check it live" : "Proven by a live run"}
        </Badge>
      </div>
      <p className="mt-4 font-medium leading-snug">{attack.attempt}</p>
      <p className="mt-2 text-sm">
        <span className="font-medium text-ok">Refused by the {attack.refusedBy}.</span> <span className="text-muted">{attack.how}</span>
      </p>
      {children}
      <div className="mt-auto space-y-3 pt-5">
        {onRun && (
          <Button variant="secondary" size="sm" onClick={onRun} busy={busy === true} disabled={busy === true}>
            <Play className="size-3.5" aria-hidden /> Run this check
          </Button>
        )}
        <CommandLine command={attack.command} />
      </div>
    </Card>
  );
}

function LinkList({ links }: { links: readonly EvidenceLink[] }) {
  return (
    <ul className="mt-4 divide-y divide-line/70 text-sm">
      {links.map((l) => (
        <li key={l.label + l.short} className="flex items-center justify-between gap-3 py-2">
          <span className="text-muted">{l.label}</span>
          {l.href ? (
            <a href={l.href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-xs underline-offset-4 hover:underline">
              {l.short} <ArrowUpRight className="size-3" aria-hidden />
            </a>
          ) : (
            <span className="flex min-w-0 items-center gap-1">
              <Mono className="truncate text-xs">{l.short}</Mono>
              <CopyButton value={l.short} label={`Copy ${l.label}`} />
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function JudgeClient() {
  const [zk, setZk] = useState(idleZk);
  const [cap, setCap] = useState<Check<AgentCapResult>>({ state: "idle" });
  const [reserves, setReserves] = useState<Check<ReservesResult>>({ state: "idle" });
  const [bankProof, setBankProof] = useState<Check<BankProofResult>>({ state: "idle" });
  const [running, setRunning] = useState(false);

  async function checkZk() {
    setZk(Object.fromEntries(TAMPERS.map((t) => [t, { state: "running" }])) as Record<Tamper, Check<ZkCheckResult>>);
    const results = await Promise.all(TAMPERS.map(async (t) => [t, await runZk(t)] as const));
    setZk(Object.fromEntries(results) as Record<Tamper, Check<ZkCheckResult>>);
  }

  async function checkCap() {
    setCap({ state: "running" });
    setCap(await runCap());
  }

  async function checkReserves() {
    setReserves({ state: "running" });
    setReserves(await runReserves());
  }

  async function checkBankProof() {
    setBankProof({ state: "running" });
    setBankProof(await runBankProof());
  }

  async function runAll() {
    setRunning(true);
    await Promise.all([checkZk(), checkCap(), checkReserves(), checkBankProof()]);
    setRunning(false);
  }

  const zkBusy = TAMPERS.some((t) => zk[t].state === "running");

  return (
    <>
      <MarketingNav />
      <main>
        <Section className="pt-14 sm:pt-20">
          <Eyebrow>For judges</Eyebrow>
          <h1 className="mt-3 max-w-3xl text-4xl font-semibold tracking-tight sm:text-5xl sm:leading-[1.05]">Five ways to cheat PayLine. All refused, on-chain or in code.</h1>
          <p className="mt-5 max-w-2xl text-lg text-muted">
            One click runs the checks that can run live: the contract verifying a private receipt proof, the hosted API refusing an agent over its cap, the contract's own count of what the anchor owes against what it holds, and a zkTLS proof that the bank accepted a payout. Every flow below ran end to end on Stellar testnet, with each transaction linked.
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Button size="lg" onClick={runAll} busy={running} disabled={running}>
              <ShieldCheck className="size-4" aria-hidden /> Run the live checks
            </Button>
            <a href={contractUrl(REGISTRY.contractId)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 text-sm underline-offset-4 hover:underline">
              Contract <Mono>{REGISTRY.contractId.slice(0, 8)}…</Mono> on Stellar Expert <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          </div>
          <div className="mt-8 max-w-3xl">
            <Notice>
              {SETTLEMENT_LABEL}. Test USDC on Stellar testnet; naira goes to the Nomba sandbox, which accepts a transfer but never confirms it. So the hosted demo marks an accepted transfer paid after two minutes and records it as sandbox-assumed (bank reference <Mono>sandbox-assumed-…</Mono>), never as a bank confirmation. No real money moves.
            </Notice>
          </div>
        </Section>

        <Section id="attacks" className="pt-0">
          <SectionIntro eyebrow="Security" title={<>Five attacks, all refused</>} body="Limits live in the contract, the treasury's smart account, or plain code. None live in a prompt." />
          <div className="mt-10 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
            {ATTACKS.map((a, i) => {
              if (a.key === "zk-tamper")
                return (
                  <AttackCard key={a.key} attack={a} n={i + 1} onRun={checkZk} busy={zkBusy}>
                    <ZkPanel checks={zk} />
                  </AttackCard>
                );
              if (a.key === "agent-cap")
                return (
                  <AttackCard key={a.key} attack={a} n={i + 1} onRun={checkCap} busy={cap.state === "running"}>
                    <CapPanel check={cap} />
                  </AttackCard>
                );
              return <AttackCard key={a.key} attack={a} n={i + 1} />;
            })}
          </div>
          <p className="mt-6 max-w-3xl text-sm text-muted">
            The proof check simulates <Mono>verify_receipt_proof</Mono> against the live contract over Soroban RPC: it reads chain state and needs no signature, so nothing is written. The other three ran live on testnet; their commands rerun them.
          </p>
        </Section>

        <Section id="reserves" className="pt-0">
          <SectionIntro eyebrow="Proof of reserves" title={<>What the anchor owes, read from the contract</>} body="Read live from the hosted payline_registry, the one this site pays through, over Soroban RPC. Nothing is signed or written." />
          <div className="mt-10">
            <ReservesPanel check={reserves} onRun={checkReserves} />
          </div>
        </Section>

        <Section id="bank-proof" className="pt-0">
          <SectionIntro eyebrow="zkTLS bank proof" title={<>The bank&apos;s answer, signed and checked on chain</>} body="Read live from payline_bank_proof and payline_registry over Soroban RPC. Nothing is signed or written." />
          <div className="mt-10">
            <BankProofPanel check={bankProof} onRun={checkBankProof} />
          </div>
        </Section>

        <Section id="live" className="pt-0">
          <SectionIntro eyebrow="Live on testnet" title={<>Pay a bank the way an agent does</>} body="A demo wallet makes the full x402 payout for you: 402, sign, retry, settle, receipt, then the sandbox bank." />
          <div className="mt-10">
            <LiveDemo />
          </div>
        </Section>

        <Section id="proof" className="pt-0">
          <SectionIntro eyebrow="Proven flows" title={<>Every transaction, linked</>} body="Run on 21 Dec 2026 against the contract above. Each command reruns the flow on testnet." />
          <div className="mt-10 grid gap-5 md:grid-cols-2">
            {FLOWS.map((f) => (
              <Card key={f.key} className="flex flex-col p-6">
                <p className="font-medium">{f.title}</p>
                <p className="mt-2 text-sm text-muted">{f.body}</p>
                <LinkList links={f.links} />
                <div className="mt-auto pt-4">
                  <CommandLine command={f.command} />
                </div>
              </Card>
            ))}
            <Card className="flex flex-col p-6">
              <p className="font-medium">The contract itself</p>
              <p className="mt-2 text-sm text-muted">payline_registry: payees, payroll runs, receipts, private receipt proofs, the oracle rate guard and proof of reserves.</p>
              <LinkList
                links={[
                  { label: "Contract", href: contractUrl(REGISTRY.contractId), short: `${REGISTRY.contractId.slice(0, 10)}…` },
                  { label: "Deploy", href: txUrl(REGISTRY.deployTx), short: `${REGISTRY.deployTx.slice(0, 10)}…` },
                ]}
              />
            </Card>
          </div>
        </Section>

        <Section id="rerun" className="pt-0">
          <Card className="p-8 lg:p-10">
            <Eyebrow>Run it yourself</Eyebrow>
            <p className="mt-3 text-2xl font-semibold tracking-tight">Every claim on this page reruns from the repo</p>
            <p className="mt-2 max-w-2xl text-sm text-muted">
              Clone it, run <Mono>pnpm install</Mono> and <Mono>pnpm setup:testnet</Mono> (it makes fresh testnet keys and funds them from Friendbot), then any command above. The naira leg needs your own Nomba sandbox keys in <Mono>.env</Mono>; the contract, smart account and proof checks do not. Each run writes its hashes to <Mono>deploy/testnet.json</Mono>, and a test fails if this page drifts from that file.
            </p>
            <a href="https://github.com/Ritapossible/PayLine" target="_blank" rel="noreferrer" className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium underline-offset-4 hover:underline">
              github.com/Ritapossible/PayLine <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
          </Card>
        </Section>
      </main>
      <SiteFooter />
    </>
  );
}
