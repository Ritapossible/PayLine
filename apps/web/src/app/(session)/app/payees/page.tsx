"use client";

import { EmailInvites } from "@/components/app/email-invites";
import { Fragment, useState, type FormEvent } from "react";
import { Bot, ChevronDown, Lock, ShieldAlert, UserMinus, UserPlus, UserRound } from "lucide-react";
import { ErrorPanel, LoadingCard, PayeeName, SectionTitle, SignerFeedback, SplitBar, useEmployer, useSignAndSubmit, useSignVerb } from "@/components/app/common";
import { Button, Card, cx, EmptyState, Field, Input, Notice, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { SampleSource } from "@/lib/sample";
import { errorMessage, isForbidden } from "@/lib/source";
import type { Payee } from "@/lib/types";

const STELLAR = /^G[A-Z2-7]{55}$/;
// A payee's owner can also be a passkey wallet (a contract address, C…).
const OWNER = /^[GC][A-Z2-7]{55}$/;

type Attempt = { payeeId: number; tone: "ok" | "info" | "bad"; title: string; detail: string };

/**
 * Asks the API, as the employer, to send a payee's USDC share to the
 * employer's own wallet, and shows exactly what comes back. Nothing is ever
 * signed or sent from here.
 */
function useRedirectAttempt(employerWallet: string | null) {
  const { source } = useSession();
  const [busy, setBusy] = useState<number | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);

  async function tryRedirect(payee: Payee) {
    if (!source || !payee.destination || !employerWallet) return;
    setBusy(payee.id);
    setAttempt(null);
    const d = payee.destination;
    const sample = source instanceof SampleSource;
    try {
      const prepared = sample
        ? await source.employerSetDestination(payee.id)
        : await source.setDestination(payee.id, { naira_bps: d.naira_bps, usdc_wallet: employerWallet, ...(d.naira_bps > 0 ? { bank_ref: d.bank_ref } : {}) });
      // Only the owner gets a transaction back, so this account owns the payee. Leave it unsigned.
      setAttempt({
        payeeId: payee.id,
        tone: "info",
        title: "You own this payee, so this isn't a redirect",
        detail: `Transaction ${prepared.id} is waiting for the owner's signature. Nothing was sent.`,
      });
    } catch (error) {
      setAttempt(
        isForbidden(error)
          ? {
              payeeId: payee.id,
              tone: "ok",
              title: sample ? "Refused (sample: the live API gives this same answer)" : "Refused by the PayLine API",
              detail: `"${errorMessage(error)}". The API checks the payee's owner before it builds anything. The contract checks again: set_destination needs the owner's own signature, so a transaction built any other way fails on Stellar too. Nothing was signed or changed.`,
            }
          : { payeeId: payee.id, tone: "bad", title: "The attempt didn't get an answer", detail: errorMessage(error) },
      );
    } finally {
      setBusy(null);
    }
  }

  return { busy, attempt, tryRedirect };
}

export default function Payees() {
  const { source } = useSession();
  const data = useData((s) => s.payees());
  const employer = useEmployer();
  const treasury = employer.data?.treasury ?? null;
  // The list also holds payees this person owns under other employers: the team is the ones this business pays.
  const team = data.data ? (treasury ? data.data.filter((p) => p.employer === treasury.account) : data.data) : null;
  const redirect = useRedirectAttempt(treasury?.account ?? null);
  const signer = useSignAndSubmit();
  const verb = useSignVerb("transaction");
  const [kind, setKind] = useState<"human" | "agent">("human");
  const [owner, setOwner] = useState("");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<number | null>(null);
  const [changing, setChanging] = useState<number | null>(null);

  // Taking someone off the payroll, or inviting them back: the business signs with its own account.
  async function membership(payee: Payee, action: "remove" | "reinvite") {
    if (!source) return;
    setError(null);
    setDone(null);
    setChanging(payee.id);
    try {
      const tx = action === "remove" ? await source.removePayee(payee.id) : await source.reinvitePayee(payee.id);
      const result = await signer.run(tx);
      if (result) {
        setDone(
          action === "remove"
            ? `Payee #${payee.id} is off the payroll. Later runs pay them nothing; their past payslips stay.`
            : `Payee #${payee.id} is invited back. They're paid again once they accept and choose where their pay goes.`,
        );
        setConfirmRemove(null);
        data.reload();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setChanging(null);
    }
  }

  async function invite(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    setError(null);
    setDone(null);
    if (!OWNER.test(owner.trim())) return setError("The owner must be a Stellar address: an account (G…) or a passkey wallet (C…).");
    if (kind === "agent" && !STELLAR.test(agent.trim())) return setError("The agent's key must be a Stellar account address (G…).");
    setBusy(true);
    try {
      const tx = await source.invitePayee(kind === "agent" ? { owner: owner.trim(), kind, agent: agent.trim() } : { owner: owner.trim(), kind });
      const result = await signer.run(tx);
      if (result) {
        setDone(kind === "agent" ? "Invite sent. The owner accepts it in My pay." : "Invite sent. The payee accepts it from My pay with their own wallet.");
        setOwner("");
        setAgent("");
        data.reload();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader back={{ href: "/app", label: "Overview" }} eyebrow="Payroll" title="Team" description="Invite people by email. They choose where their pay goes." />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_16rem] 2xl:grid-cols-[2.1fr_1fr]">
        <div>
          {data.error ? (
            <ErrorPanel error={data.error} retry={data.reload} />
          ) : !team ? (
            <LoadingCard rows={5} />
          ) : (
            <Card className="overflow-hidden">
              {team.length === 0 ? (
                <EmptyState icon={<UserPlus className="size-5" />} title="No payees yet">
                  Invite someone by email to start.
                </EmptyState>
              ) : (
                <Table head={["Payee", "Split", "Paid into", "Status"]}>
                  {team.map((p) => (
                    <Fragment key={p.id}>
                    <tr className="align-top">
                      <td className="px-5 py-3.5">
                        <PayeeName payee={p} />
                      </td>
                      <td className="px-5 py-3.5">{p.destination ? <SplitBar nairaBps={p.destination.naira_bps} /> : <span className="text-sm text-muted">Not chosen yet</span>}</td>
                      <td className="min-w-[9rem] px-5 py-3.5 text-sm">
                        {p.destination?.bank ? (
                          <>
                            <p className="font-medium">{p.destination.bank.account_name}</p>
                            <p className="text-xs text-muted">
                              {p.destination.bank.bank_name} {p.destination.bank.account_number}
                            </p>
                          </>
                        ) : p.destination ? (
                          <span className="text-muted">USDC wallet only</span>
                        ) : (
                          <span className="text-muted">Waiting for the payee</span>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-right">
                        <StatusBadge status={p.status} />
                        {treasury && p.status !== "removed" && confirmRemove !== p.id && (
                          <button
                            type="button"
                            onClick={() => setConfirmRemove(p.id)}
                            disabled={changing !== null}
                            className="mt-2 flex w-full items-center justify-end gap-1.5 whitespace-nowrap text-xs font-medium text-muted underline-offset-4 hover:text-bad hover:underline disabled:opacity-50"
                          >
                            <UserMinus className="size-3.5" aria-hidden />
                            Remove from payroll
                          </button>
                        )}
                        {treasury && p.status === "removed" && (
                          <button
                            type="button"
                            onClick={() => void membership(p, "reinvite")}
                            disabled={changing !== null}
                            className="mt-2 block w-full text-right text-xs font-medium text-muted underline-offset-4 hover:text-ink hover:underline disabled:opacity-50"
                          >
                            {changing === p.id ? "Inviting back…" : "Invite back"}
                          </button>
                        )}
                        {treasury && p.status === "active" && p.destination && p.owner !== treasury.account && (
                          <button
                            type="button"
                            onClick={() => void redirect.tryRedirect(p)}
                            disabled={redirect.busy !== null}
                            className="mt-2 block w-full text-right text-xs font-medium text-muted underline-offset-4 hover:text-ink hover:underline disabled:opacity-50"
                          >
                            {redirect.busy === p.id ? "Asking…" : "Try to redirect this pay"}
                          </button>
                        )}
                      </td>
                    </tr>
                    {treasury && confirmRemove === p.id && (
                      <tr>
                        <td colSpan={4} className="px-5 pb-4">
                          <div className="flex flex-col gap-3 rounded-lg border border-line bg-canvas p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
                            <div>
                              <p className="font-medium">Remove payee #{p.id} from your payroll?</p>
                              <p className="mt-0.5 text-muted">Later runs pay them nothing. Their past payslips stay, and you can invite them back.</p>
                            </div>
                            <div className="flex shrink-0 gap-2">
                              <Button variant="secondary" size="sm" onClick={() => setConfirmRemove(null)} disabled={changing === p.id}>
                                Cancel
                              </Button>
                              <Button variant="danger" size="sm" onClick={() => void membership(p, "remove")} busy={changing === p.id}>
                                {verb === "sample" ? "Remove (sample)" : `Remove and ${verb}`}
                              </Button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                    </Fragment>
                  ))}
                </Table>
              )}
            </Card>
          )}
        </div>

        <div className="space-y-4">
          <SectionTitle>Invite by email</SectionTitle>
          <EmailInvites employer={!!treasury} onAdded={data.reload} />
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-[var(--radius-card)] border border-line/70 bg-card px-5 py-4 text-sm font-medium shadow-[var(--shadow-card)] hover:border-ink/30 [&::-webkit-details-marker]:hidden">
              <span>Invite by Stellar address or add an agent</span>
              <ChevronDown className="size-4 shrink-0 text-muted transition-transform group-open:rotate-180" aria-hidden />
            </summary>
            <Card className="mt-3 p-6">
              <form onSubmit={invite} className="space-y-4">
                <div className="grid grid-cols-2 gap-2 rounded-full bg-canvas p-1">
                  {(["human", "agent"] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setKind(k)}
                      className={cx("flex items-center justify-center gap-2 rounded-full py-2 text-sm font-medium transition-colors", kind === k ? "bg-card shadow-sm" : "text-muted")}
                    >
                      {k === "human" ? <UserRound className="size-4" aria-hidden /> : <Bot className="size-4" aria-hidden />}
                      {k === "human" ? "Person" : "Agent"}
                    </button>
                  ))}
                </div>
                <Field label={kind === "agent" ? "Owner's Stellar address" : "Their Stellar address"} hint={kind === "agent" ? "The agent's owner. They choose where its pay goes." : "They accept and choose their own split."}>
                  <Input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="G… or C…" className="font-mono text-sm" spellCheck={false} />
                </Field>
                {kind === "agent" && (
                  <Field label="Agent's key" hint="The agent's own account. It can't change where its pay goes.">
                    <Input value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="G…" className="font-mono text-sm" spellCheck={false} />
                  </Field>
                )}
                <Button type="submit" className="w-full" busy={busy || signer.busy !== null}>
                  {verb === "sample" ? "Invite (sample)" : `Invite and ${verb}`}
                </Button>
              </form>
            </Card>
          </details>
          <SignerFeedback signer={signer} error={error} />
          {done && <Notice tone="ok">{done}</Notice>}
          <Card className="flex gap-3 p-5">
            <Lock className="mt-0.5 size-5 shrink-0" aria-hidden />
            <div className="text-sm">
              <p className="font-medium">You can&apos;t redirect anyone&apos;s pay</p>
              <p className="mt-1 text-muted">
                Only a payee&apos;s owner can set or change their split and bank account. The contract refuses the change from anyone else, including you.
                {treasury && " Use “Try to redirect this pay” on an active payee to see the refusal for yourself."}
              </p>
            </div>
          </Card>
          {redirect.attempt && (
            <Card className="flex gap-3 p-5">
              <ShieldAlert className="mt-0.5 size-5 shrink-0" aria-hidden />
              <div className="text-sm">
                <p className="font-medium">
                  Payee #{redirect.attempt.payeeId}: {redirect.attempt.title}
                </p>
                <div className="mt-2">
                  <Notice tone={redirect.attempt.tone}>{redirect.attempt.detail}</Notice>
                </div>
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
