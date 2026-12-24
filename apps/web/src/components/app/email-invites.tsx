"use client";

import { useState, type FormEvent } from "react";
import { Mail, X } from "lucide-react";
import { Button, Card, CopyButton, Field, Input, Notice } from "@/components/ui";
import { SignerFeedback, useSignAndSubmit } from "@/components/app/common";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import type { EmailInvite } from "@/lib/types";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Where an invited person signs up; the site's own address, so it works on any deployment. */
const SIGN_UP_URL = typeof window === "undefined" ? "https://payline.r3ta.xyz/sign-in" : `${window.location.origin}/sign-in`;

const STATE: Record<EmailInvite["state"], string> = {
  waiting_for_signup: "Waiting for them to join",
  waiting_for_wallet: "Waiting for their wallet",
  ready: "Ready to add",
  sending: "Adding on chain…",
  sent: "Added · they accept in My pay",
  accepted: "Accepted · on payroll",
};

/**
 * Invites by email. PayLine finds the person by the email Privy verified and
 * uses the address from their own account, so the employer never types or
 * picks one. Only the payroll employer can add them on-chain.
 */
export function EmailInvites({ employer, onAdded }: { employer: boolean; onAdded: () => void }) {
  const { source, session } = useSession();
  const list = useData((s) => s.emailInvites());
  const signer = useSignAndSubmit();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function invite(e: FormEvent) {
    e.preventDefault();
    if (!source) return;
    setError(null);
    setDone(null);
    if (!EMAIL.test(email.trim())) return setError("Enter an email address.");
    setBusy("new");
    try {
      const made = await source.createEmailInvite(email.trim(), name.trim() || null);
      setDone(
        made.state === "waiting_for_signup"
          ? `Saved. PayLine doesn't email anyone for you yet: send ${made.email} the sign-up link below and ask them to sign in with that email.`
          : `${made.email} is on PayLine already.`,
      );
      setEmail("");
      setName("");
      list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function add(invite: EmailInvite) {
    if (!source) return;
    setError(null);
    setDone(null);
    setBusy(invite.id);
    try {
      const result = await signer.run(await source.sendEmailInvite(invite.id));
      if (result) {
        setDone(`Added ${invite.name ?? invite.email}. They accept in My pay and choose where their pay goes.`);
        list.reload();
        onAdded();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  async function cancel(invite: EmailInvite) {
    if (!source) return;
    setBusy(invite.id);
    try {
      await source.cancelEmailInvite(invite.id);
      list.reload();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const invites = list.data ?? [];
  return (
    <div className="space-y-4">
      <Card className="p-6">
        <form onSubmit={invite} className="space-y-4">
          <Field label="Email">
            <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" autoComplete="off" />
          </Field>
          <Field label="Name" hint="Optional. Shown to you only.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ngozi Okafor" maxLength={100} />
          </Field>
          <Button type="submit" className="w-full" busy={busy === "new"} disabled={session?.mode === "sample"}>
            <Mail className="size-4" aria-hidden /> {session?.mode === "sample" ? "Invite (sample)" : "Invite by email"}
          </Button>
        </form>
        <div className="mt-4 flex items-center justify-between gap-3 rounded-lg bg-canvas p-3 text-xs text-muted">
          <span>PayLine doesn&apos;t send the email yet. Share this sign-up link with the person; once they sign in with the email you entered, they show up here.</span>
          <CopyButton value={SIGN_UP_URL} label="Copy link" />
        </div>
      </Card>

      <SignerFeedback signer={signer} error={error} />
      {done && <Notice tone="ok">{done}</Notice>}

      {invites.length > 0 && (
        <Card className="divide-y divide-line">
          {invites.map((i) => (
            <div key={i.id} className="flex items-start justify-between gap-3 p-4">
              <div className="min-w-0 text-sm">
                <p className="truncate font-medium">{i.name ?? i.email}</p>
                {i.name && <p className="truncate text-xs text-muted">{i.email}</p>}
                <p className="mt-1 text-xs text-muted">{STATE[i.state]}</p>
                {i.state === "ready" && employer && (
                  <Button size="sm" className="mt-2" onClick={() => void add(i)} busy={busy === i.id || signer.busy !== null}>
                    Add to payroll
                  </Button>
                )}
                {i.state === "ready" && !employer && <p className="mt-1 text-xs text-muted">Adding needs your payroll contract.</p>}
              </div>
              {i.state !== "sent" && i.state !== "sending" && i.state !== "accepted" && (
                <button type="button" onClick={() => void cancel(i)} disabled={busy === i.id} className="grid size-7 shrink-0 place-items-center rounded-full text-muted hover:bg-ink/5 hover:text-ink" aria-label={`Cancel invite to ${i.email}`}>
                  <X className="size-4" />
                </button>
              )}
            </div>
          ))}
        </Card>
      )}
    </div>
  );
}
