"use client";

import { useState, type FormEvent } from "react";
import { Bot, Lock, UserPlus, UserRound } from "lucide-react";
import { ErrorPanel, InlineError, LoadingCard, PayeeName, SectionTitle, SplitBar, useSignAndSubmit } from "@/components/app/common";
import { Button, Card, cx, EmptyState, Field, Input, Notice, PageHeader, StatusBadge, Table } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";

const STELLAR = /^G[A-Z2-7]{55}$/;
// A payee's owner can also be a passkey wallet (a contract address, C…).
const OWNER = /^[GC][A-Z2-7]{55}$/;

export default function Payees() {
  const { source, session } = useSession();
  const data = useData((s) => s.payees());
  const signer = useSignAndSubmit();
  const [kind, setKind] = useState<"human" | "agent">("human");
  const [owner, setOwner] = useState("");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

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
        setDone(kind === "agent" ? "Invite sent. The owner accepts it from My pay and chooses where the agent's pay goes." : "Invite sent. The payee accepts it from My pay with their own wallet.");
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
      <PageHeader eyebrow="Payroll" title="Payees" description="People and agents you pay. You invite them; they decide where their pay goes." />

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_16rem] 2xl:grid-cols-[2.1fr_1fr]">
        <div>
          {data.error ? (
            <ErrorPanel error={data.error} retry={data.reload} />
          ) : !data.data ? (
            <LoadingCard rows={5} />
          ) : (
            <Card className="overflow-hidden">
              {data.data.length === 0 ? (
                <EmptyState icon={<UserPlus className="size-5" />} title="No payees yet">
                  Invite someone by their Stellar address to start.
                </EmptyState>
              ) : (
                <Table head={["Payee", "Split", "Paid into", "Status"]}>
                  {data.data.map((p) => (
                    <tr key={p.id}>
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
                      </td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          )}
        </div>

        <div className="space-y-4">
          <SectionTitle>Invite a payee</SectionTitle>
          <Card className="p-6">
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
              <Field label={kind === "agent" ? "Owner's Stellar address" : "Their Stellar address"} hint={kind === "agent" ? "The person who owns the agent. They accept the invite and choose where its pay goes." : "They sign to accept and choose their own split. A passkey wallet address (C…) works too."}>
                <Input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="G… or C…" className="font-mono text-sm" spellCheck={false} />
              </Field>
              {kind === "agent" && (
                <Field label="Agent's key" hint="The agent's own account. It can't change where its pay goes.">
                  <Input value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="G…" className="font-mono text-sm" spellCheck={false} />
                </Field>
              )}
              <Button type="submit" className="w-full" busy={busy || signer.busy !== null}>
                {session?.mode === "live" ? "Invite and sign in Freighter" : "Invite (sample)"}
              </Button>
            </form>
          </Card>
          <InlineError message={error ?? signer.error} />
          {done && <Notice tone="ok">{done}</Notice>}
          <Card className="flex gap-3 p-5">
            <Lock className="mt-0.5 size-5 shrink-0" aria-hidden />
            <div className="text-sm">
              <p className="font-medium">You can&apos;t redirect anyone&apos;s pay</p>
              <p className="mt-1 text-muted">Only a payee&apos;s owner can set or change their split and bank account. The contract refuses the change from anyone else, including you.</p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
