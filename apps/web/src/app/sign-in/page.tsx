"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, Mail, ShieldCheck, Sparkles, Wallet } from "lucide-react";
import { LogoMark } from "@/components/logo";
import { Button, Card, Eyebrow, Notice } from "@/components/ui";
import { useSession } from "@/lib/session";
import { API_URL, errorMessage, publicApi } from "@/lib/source";
import { SETTLEMENT_LABEL } from "@/lib/types";

export default function SignInPage() {
  const router = useRouter();
  const { ready, session, startSample, signInWithStellar } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [privy, setPrivy] = useState<boolean | null>(null);

  useEffect(() => {
    if (ready && session) router.replace("/app");
  }, [ready, session, router]);

  useEffect(() => {
    publicApi.methods().then(
      (m) => setPrivy(m.privy),
      () => setPrivy(false),
    );
  }, []);

  async function stellar() {
    setBusy(true);
    setError(null);
    try {
      await signInWithStellar();
      router.replace("/app");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1fr_1.05fr]">
      <div className="flex flex-col px-6 py-8 sm:px-12">
        <Link href="/" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden /> Back to Payline
        </Link>
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center py-12">
          <LogoMark className="size-11" />
          <h1 className="mt-8 text-3xl font-semibold tracking-tight">Sign in to Payline</h1>
          <p className="mt-2 text-muted">Use a Stellar testnet wallet. Your wallet signs a one-time challenge; nothing is sent and no fee is charged.</p>

          <div className="mt-8 space-y-3">
            <Button className="w-full" size="lg" onClick={stellar} busy={busy}>
              <Wallet className="size-4" aria-hidden /> Sign in with a Stellar wallet
            </Button>
            <Button className="w-full" size="lg" variant="secondary" disabled title={privy ? undefined : "Coming soon"}>
              <Mail className="size-4" aria-hidden /> Continue with email or Google
              <span className="rounded-full bg-canvas px-2 py-0.5 text-[0.7rem] text-muted">Soon</span>
            </Button>
          </div>

          {error && (
            <div className="mt-4">
              <Notice tone="bad">{error}</Notice>
            </div>
          )}

          <div className="my-8 flex items-center gap-4 text-xs uppercase tracking-[0.14em] text-faint">
            <span className="h-px flex-1 bg-line" /> or <span className="h-px flex-1 bg-line" />
          </div>

          <button
            type="button"
            onClick={() => {
              startSample();
              router.replace("/app");
            }}
            className="group flex w-full items-center gap-4 rounded-2xl border border-dashed border-line-strong bg-card/60 p-4 text-left transition-colors hover:border-ink/40 hover:bg-card"
          >
            <span className="grid size-10 place-items-center rounded-xl bg-canvas">
              <Sparkles className="size-4" aria-hidden />
            </span>
            <span className="flex-1">
              <span className="block font-medium">Explore with sample data</span>
              <span className="block text-sm text-muted">A demo company with a team, payouts and payslips. Nothing touches the chain.</span>
            </span>
          </button>

          <p className="mt-8 text-xs leading-relaxed text-faint">
            Talking to <span className="font-mono">{API_URL}</span>. {SETTLEMENT_LABEL}.
          </p>
        </div>
      </div>

      <div className="relative hidden p-4 lg:block">
        <div className="dot-grid relative flex h-full flex-col justify-end overflow-hidden rounded-[2.25rem] bg-ink p-12 text-white">
          <div className="bg-gradient-brand absolute -right-20 -top-20 size-96 rounded-full opacity-50 blur-3xl" />
          <div className="relative max-w-md">
            <Eyebrow className="text-sand">Why a wallet</Eyebrow>
            <p className="mt-4 text-3xl font-semibold leading-tight tracking-tight">
              The key that signs you in is <span className="text-gradient">the key that approves money.</span>
            </p>
            <p className="mt-4 text-white/65">Payroll runs, invites and changes to where pay goes all need your signature, not just a session.</p>
            <Card className="mt-10 flex items-center gap-3 p-4 text-ink">
              <ShieldCheck className="size-5 text-ok" aria-hidden />
              <div className="text-sm">
                <p className="font-medium">Testnet only</p>
                <p className="text-muted">Switch Freighter to Testnet before you sign.</p>
              </div>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
