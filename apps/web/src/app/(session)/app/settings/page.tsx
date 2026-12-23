"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Building2, UserRound } from "lucide-react";
import { ErrorPanel, LoadingCard, SectionTitle } from "@/components/app/common";
import { Button, Card, CopyButton, Field, Input, Mono, Notice, PageHeader, cx } from "@/components/ui";
import { useAccount } from "@/lib/account";
import { usePrivyAuth } from "@/lib/privy";
import { useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import { formatDate } from "@/components/app/common";
import type { AccountKind } from "@/lib/types";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
      <p className="text-sm text-muted">{label}</p>
      <div className="min-w-0 text-sm sm:text-right">{children}</div>
    </div>
  );
}

export default function SettingsPage() {
  const { source, session, account, signOut } = useSession();
  const { me, kind } = useAccount();
  const privy = usePrivyAuth();
  const router = useRouter();
  const sample = session?.mode === "sample";
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    if (me.data) setName(me.data.organization.name);
  }, [me.data]);

  async function run(key: string, action: () => Promise<unknown>, message: string) {
    setBusy(key);
    setError(null);
    setSaved(null);
    try {
      await action();
      me.reload();
      setSaved(message);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function verifyEmail() {
    if (!source) return;
    await run(
      "email",
      async () => {
        const token = await privy.identityToken();
        if (!token) throw new Error("Couldn't read your verified email from Privy. Sign out, sign in with email or Google, and try again.");
        await source.verifyEmail(token);
      },
      "Email verified.",
    );
  }

  if (me.error) return <ErrorPanel error={me.error} retry={me.reload} />;
  if (!me.data) return <LoadingCard rows={6} />;
  const data = me.data;
  const hasPrivy = data.sign_in_methods.some((m) => m.provider === "privy");

  return (
    <div className="max-w-3xl space-y-8">
      <PageHeader back={{ href: "/app", label: "Overview" }} title="Settings" description="Your account, sign-in and wallet." />

      {error && <Notice tone="bad">{error}</Notice>}
      {saved && <Notice tone="ok">{saved}</Notice>}

      <section className="space-y-3">
        <SectionTitle>Account type</SectionTitle>
        <div className="grid gap-3 sm:grid-cols-2">
          {(
            [
              { k: "business", title: "Business", body: "Pay a team and invite people by email.", icon: Building2 },
              { k: "individual", title: "Individual", body: "Get paid and send naira from USDC.", icon: UserRound },
            ] as { k: AccountKind; title: string; body: string; icon: typeof Building2 }[]
          ).map((c) => (
            <button
              key={c.k}
              type="button"
              disabled={sample || busy !== null || kind === c.k}
              aria-pressed={kind === c.k}
              onClick={() => source && void run("kind", () => source.setAccountKind(c.k), `This is now ${c.k === "business" ? "a business" : "an individual"} account.`)}
              className="text-left disabled:cursor-default"
            >
              <Card className={cx("flex h-full gap-3 p-4 transition-colors", kind === c.k ? "border-ink ring-1 ring-ink" : "hover:border-ink/30")}>
                <c.icon className="mt-0.5 size-5 shrink-0" aria-hidden />
                <div>
                  <p className="font-medium">{c.title}</p>
                  <p className="mt-0.5 text-sm text-muted">{c.body}</p>
                </div>
              </Card>
            </button>
          ))}
        </div>
      </section>

      {kind === "business" && (
        <section className="space-y-3">
          <SectionTitle>Business</SectionTitle>
          <Card className="p-5">
            <form
              className="flex flex-col gap-3 sm:flex-row sm:items-end"
              onSubmit={(e) => {
                e.preventDefault();
                if (source && name.trim()) void run("name", () => source.renameOrganization(name.trim()), "Business name saved.");
              }}
            >
              <div className="flex-1">
                <Field label="Business name">
                  <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} disabled={sample} />
                </Field>
              </div>
              <Button type="submit" variant="secondary" busy={busy === "name"} disabled={sample || !name.trim() || name.trim() === data.organization.name}>
                Save
              </Button>
            </form>
          </Card>
        </section>
      )}

      <section className="space-y-3">
        <SectionTitle>Profile</SectionTitle>
        <Card className="divide-y divide-line px-5">
          <Row label="Email">
            {data.email ? (
              <span>
                {data.email} <span className="ml-1 rounded-full bg-ok/10 px-2 py-0.5 text-xs font-medium text-ok">Verified</span>
              </span>
            ) : hasPrivy && privy.configured ? (
              <Button size="sm" variant="secondary" onClick={() => void verifyEmail()} busy={busy === "email"}>
                Verify my email
              </Button>
            ) : (
              <span className="text-muted">Sign in with email or Google once to add it. Employers invite you by it.</span>
            )}
          </Row>
          <Row label="PayLine ID">
            <span className="inline-flex items-center gap-2">
              <Mono>{data.id}</Mono>
              <CopyButton value={data.id} />
            </span>
          </Row>
          <Row label="Member since">{formatDate(data.created_at)}</Row>
        </Card>
      </section>

      <section className="space-y-3">
        <SectionTitle>Sign-in and wallet</SectionTitle>
        <Card className="divide-y divide-line px-5">
          {data.sign_in_methods.map((m) => (
            <Row key={`${m.provider}:${m.subject}`} label={m.provider === "privy" ? "Email or Google" : "Stellar wallet"}>
              <span className="text-muted">Linked {formatDate(m.linked_at)}</span>
            </Row>
          ))}
          <Row label="Wallet that approves money">
            {account ? (
              <span className="inline-flex items-center gap-2">
                <Mono>{`${account.slice(0, 6)}…${account.slice(-6)}`}</Mono>
                <CopyButton value={account} />
              </span>
            ) : (
              <Link href="/app/wallet" className="font-medium underline">
                Make your wallet
              </Link>
            )}
          </Row>
        </Card>
      </section>

      {!sample && (
        <section className="space-y-3">
          <SectionTitle>Security</SectionTitle>
          <Card className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-sm text-muted">Signs you out on every phone and computer.</p>
            <Button
              variant="secondary"
              busy={busy === "out"}
              onClick={() =>
                void (async () => {
                  setBusy("out");
                  try {
                    await signOut({ everywhere: true });
                    router.replace("/sign-in");
                  } catch (e) {
                    setError(errorMessage(e));
                    setBusy(null);
                  }
                })()
              }
            >
              Sign out everywhere
            </Button>
          </Card>
        </section>
      )}
    </div>
  );
}
