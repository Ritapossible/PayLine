"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Building2, Check, UserRound } from "lucide-react";
import { Button, Card, Field, Input, Notice, cx } from "@/components/ui";
import { useAccount } from "@/lib/account";
import { useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import type { AccountKind } from "@/lib/types";

const CHOICES: { kind: AccountKind; title: string; body: string; points: string[]; icon: typeof Building2 }[] = [
  {
    kind: "business",
    title: "Business",
    body: "Pay your team, contractors and AI agents.",
    points: ["Invite people by email", "Run payroll in one signature", "Pay any Nigerian bank account"],
    icon: Building2,
  },
  {
    kind: "individual",
    title: "Individual",
    body: "Get paid, and send naira from USDC.",
    points: ["Accept invites from employers", "Choose your naira and USDC split", "Pay any Nigerian bank account"],
    icon: UserRound,
  },
];

export default function WelcomePage() {
  const { source, account } = useSession();
  const { me } = useAccount();
  const router = useRouter();
  const [kind, setKind] = useState<AccountKind | null>(null);
  const [company, setCompany] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function done() {
    if (!source || !kind) return;
    setBusy(true);
    setError(null);
    try {
      if (kind === "business" && company.trim()) await source.renameOrganization(company.trim());
      await source.setAccountKind(kind);
      me.reload();
      // Approving money needs a wallet: make one straight away if there isn't one yet.
      router.replace(account ? "/app" : "/app/wallet?welcome=1");
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl py-4">
      <h1 className="text-3xl font-semibold tracking-tight">Welcome to PayLine</h1>
      <p className="mt-2 text-muted">How will you use PayLine? You can change this later in Settings.</p>

      <div className="mt-8 grid gap-4 sm:grid-cols-2">
        {CHOICES.map((c) => {
          const on = kind === c.kind;
          return (
            <button key={c.kind} type="button" onClick={() => setKind(c.kind)} aria-pressed={on} className="text-left">
              <Card className={cx("h-full p-5 transition-colors", on ? "border-ink ring-1 ring-ink" : "hover:border-ink/30")}>
                <div className="flex items-center justify-between">
                  <span className="grid size-10 place-items-center rounded-xl bg-canvas">
                    <c.icon className="size-5" aria-hidden />
                  </span>
                  {on && <Check className="size-5" aria-hidden />}
                </div>
                <p className="mt-4 text-lg font-semibold">{c.title}</p>
                <p className="mt-1 text-sm text-muted">{c.body}</p>
                <ul className="mt-4 space-y-1.5 text-sm">
                  {c.points.map((p) => (
                    <li key={p} className="flex items-center gap-2">
                      <Check className="size-3.5 text-ok" aria-hidden /> {p}
                    </li>
                  ))}
                </ul>
              </Card>
            </button>
          );
        })}
      </div>

      {kind === "business" && (
        <div className="mt-6">
          <Field label="Business name">
            <Input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Acme Foods Ltd" maxLength={100} />
          </Field>
        </div>
      )}

      {error && (
        <div className="mt-4">
          <Notice tone="bad">{error}</Notice>
        </div>
      )}

      <Button className="mt-8 w-full sm:w-auto" size="lg" onClick={() => void done()} busy={busy} disabled={!kind || busy || (kind === "business" && !company.trim())}>
        Continue
      </Button>
    </div>
  );
}
