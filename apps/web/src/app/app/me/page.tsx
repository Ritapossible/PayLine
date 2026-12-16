"use client";

import Link from "next/link";
import { useState } from "react";
import { BadgeCheck, Lock, Wallet } from "lucide-react";
import { ErrorPanel, formatDate, InlineError, LoadingCard, PayeeName, SectionTitle, SplitBar, useSignAndSubmit } from "@/components/app/common";
import { Button, Card, EmptyState, Field, Input, Notice, PageHeader, Select, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { ngn, shortAddress, usdc } from "@/lib/money";
import { errorMessage } from "@/lib/source";
import type { Payee, RegisteredBankAccount } from "@/lib/types";

const STELLAR = /^G[A-Z2-7]{55}$/;

function DestinationEditor({ payee, viewer, onDone, onCancel }: { payee: Payee; viewer: string; onDone: () => void; onCancel: () => void }) {
  const { source, session } = useSession();
  const banks = useData((s) => s.banks());
  const signer = useSignAndSubmit();
  const current = payee.destination;
  const [naira, setNaira] = useState(current ? current.naira_bps / 100 : 70);
  const [wallet, setWallet] = useState(current?.usdc_wallet ?? viewer);
  const [bank, setBank] = useState<RegisteredBankAccount | null>(current?.bank ?? null);
  const [bankCode, setBankCode] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [busy, setBusy] = useState<"bank" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function registerBank() {
    if (!source) return;
    setBusy("bank");
    setError(null);
    try {
      setBank(await source.registerBankAccount({ bank_code: bankCode, account_number: accountNumber }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function save() {
    if (!source) return;
    setError(null);
    if (!STELLAR.test(wallet.trim())) return setError("The USDC wallet must be a Stellar account address (G…).");
    if (naira > 0 && !bank) return setError("Add a bank account for the naira share.");
    const destination = { naira_bps: Math.round(naira * 100), usdc_wallet: wallet.trim(), ...(naira > 0 && bank ? { bank_ref: bank.bank_ref } : {}) };
    setBusy("save");
    try {
      const tx = payee.status === "invited" ? await source.acceptInvite(payee.id, destination) : await source.setDestination(payee.id, destination);
      if (await signer.run(tx)) onDone();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-5 space-y-5 border-t border-line pt-5">
      <div>
        <div className="flex items-baseline justify-between">
          <p className="text-sm font-medium">Split</p>
          <p className="tabular text-sm">
            <b>{naira}%</b> naira · <b>{100 - naira}%</b> USDC
          </p>
        </div>
        <input type="range" min={0} max={100} step={5} value={naira} onChange={(e) => setNaira(Number(e.target.value))} className="mt-3 w-full accent-[#161616]" aria-label="Naira share" />
      </div>

      <Field label="USDC wallet" hint="Where the USDC share goes, and where a failed bank transfer is refunded.">
        <Input value={wallet} onChange={(e) => setWallet(e.target.value)} className="font-mono text-sm" spellCheck={false} />
      </Field>

      {naira > 0 && (
        <div className="space-y-3">
          <p className="text-sm font-medium">Bank account for the naira</p>
          {bank ? (
            <div className="flex items-center gap-3 rounded-2xl bg-ok-soft px-4 py-3 text-sm text-ok">
              <BadgeCheck className="size-5 shrink-0" aria-hidden />
              <span className="flex-1">
                <b className="font-semibold">{bank.account_name}</b> · {bank.bank_name} {bank.account_number}
              </span>
              <button type="button" className="text-xs font-medium underline" onClick={() => setBank(null)}>
                Change
              </button>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <Field label="Bank">
                <Select value={bankCode} onChange={(e) => setBankCode(e.target.value)}>
                  <option value="">Choose a bank</option>
                  {banks.data?.map((b) => (
                    <option key={b.code} value={b.code}>
                      {b.name}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Account number">
                <Input inputMode="numeric" maxLength={10} value={accountNumber} onChange={(e) => setAccountNumber(e.target.value.replace(/\D/g, ""))} className="font-mono" placeholder="0123456789" />
              </Field>
              <Button variant="secondary" onClick={registerBank} busy={busy === "bank"} disabled={!bankCode || accountNumber.length !== 10}>
                Check name
              </Button>
            </div>
          )}
        </div>
      )}

      <InlineError message={error ?? signer.error} />
      <div className="flex flex-wrap gap-2">
        <Button onClick={save} busy={busy === "save" || signer.busy !== null}>
          {payee.status === "invited" ? "Accept and sign" : "Save and sign"}
          {session?.mode === "sample" ? " (sample)" : ""}
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function NoWallet() {
  const { linkStellarWallet } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-8">
      <PageHeader eyebrow="Payee" title="My pay" description="Payees are owned by a Stellar account, so your pay shows here once a wallet is linked." />
      <Card>
        <EmptyState
          icon={<Wallet className="size-5" />}
          title="Link a Stellar wallet"
          action={
            <Button
              busy={busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await linkStellarWallet();
                } catch (e) {
                  setError(errorMessage(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Wallet className="size-4" aria-hidden /> Link with Freighter
            </Button>
          }
        >
          You signed in with email or Google. Your wallet signs once to prove it is yours; nothing is sent and no fee is charged.
        </EmptyState>
        {error && (
          <div className="px-6 pb-6">
            <InlineError message={error} />
          </div>
        )}
      </Card>
    </div>
  );
}

export default function MyPay() {
  const { viewer, session } = useSession();
  if (session?.mode === "live" && session.via === "privy" && !session.account) return <NoWallet />;
  return <MyPayFor viewer={viewer} session={session} />;
}

function MyPayFor({ viewer, session }: Pick<ReturnType<typeof useSession>, "viewer" | "session">) {
  const data = useData(async (s) => {
    const [payees, payslips] = await Promise.all([s.payees(), s.payslips()]);
    return { payees, payslips };
  });
  const [editing, setEditing] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);

  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data || !viewer) return <LoadingCard rows={6} />;
  const mine = data.data.payees.filter((p) => p.owner === viewer);
  const slips = data.data.payslips.filter((p) => p.owner === viewer);

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Payee"
        title="My pay"
        description={
          <>
            Payees you own, as <span className="font-mono text-sm">{shortAddress(viewer, 6)}</span>
            {session?.mode === "sample" ? " (Adaeze, in the sample)" : ""}. You choose where their pay goes, and only your signature can change it.
          </>
        }
      />

      {saved && <Notice tone="ok">Saved on-chain. The next payroll run pays to the new destination.</Notice>}

      {mine.length === 0 ? (
        <Card>
          <EmptyState icon={<Wallet className="size-5" />} title="No pay set up for this wallet">
            When an employer invites this Stellar address, the invite shows up here for you to accept.
          </EmptyState>
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          {mine.map((p) => (
            <Card key={p.id} className="p-6">
              <div className="flex items-start justify-between gap-4">
                <PayeeName payee={p} sub={false} />
                <StatusBadge status={p.status} />
              </div>
              {p.destination ? (
                <div className="mt-5 flex flex-wrap items-end justify-between gap-4">
                  <SplitBar nairaBps={p.destination.naira_bps} />
                  <div className="text-right text-sm">
                    {p.destination.bank ? (
                      <>
                        <p className="font-medium">{p.destination.bank.account_name}</p>
                        <p className="text-xs text-muted">
                          {p.destination.bank.bank_name} {p.destination.bank.account_number}
                        </p>
                      </>
                    ) : (
                      <p className="text-muted">All USDC</p>
                    )}
                  </div>
                </div>
              ) : (
                <p className="mt-4 text-sm text-muted">{p.kind === "agent" ? "You were invited to receive pay for this agent. Choose where it goes." : "You were invited to receive pay. Choose your split to accept."}</p>
              )}
              {editing === p.id ? (
                <DestinationEditor
                  payee={p}
                  viewer={viewer}
                  onCancel={() => setEditing(null)}
                  onDone={() => {
                    setEditing(null);
                    setSaved(true);
                    data.reload();
                  }}
                />
              ) : (
                <Button
                  className="mt-5"
                  variant={p.status === "invited" ? "primary" : "secondary"}
                  onClick={() => {
                    setSaved(false);
                    setEditing(p.id);
                  }}
                >
                  {p.status === "invited" ? "Accept invite" : "Change where pay goes"}
                </Button>
              )}
            </Card>
          ))}
        </div>
      )}

      <Card className="flex gap-3 p-5">
        <Lock className="mt-0.5 size-5 shrink-0" aria-hidden />
        <p className="text-sm text-muted">
          <b className="text-ink">Your employer can&apos;t change this.</b> Neither can an agent you own. The contract only accepts a new destination signed by you, the owner.
        </p>
      </Card>

      <div>
        <SectionTitle>My payslips</SectionTitle>
        <Card className="overflow-hidden">
          {slips.length === 0 ? (
            <EmptyState title="No payslips yet">They appear after your first payroll run.</EmptyState>
          ) : (
            <Table head={["Payee", "Run", "Naira received", "USDC", "Status"]}>
              {slips.map((s) => (
                <tr key={s.id} className="hover:bg-canvas/60">
                  <td className="px-5 py-3.5">
                    <Link href={`/app/payslips/${s.id}`} className="hover:underline">
                      <PayeeName payee={{ id: s.payee_id, owner: s.owner, kind: s.kind, agent: null }} sub={false} />
                    </Link>
                  </td>
                  <td className="px-5 py-3.5 text-sm text-muted">
                    {s.run_id} · {formatDate(s.created_at, false)}
                  </td>
                  <td className="tabular px-5 py-3.5 font-medium">{s.naira_bps > 0 ? ngn(s.amount_ngn) : "—"}</td>
                  <td className="tabular px-5 py-3.5">{usdc(s.usdc_leg_usdc)}</td>
                  <td className="px-5 py-3.5 text-right">
                    <StatusBadge status={s.status} />
                  </td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>
    </div>
  );
}
