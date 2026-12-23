"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { ArrowLeft, Eye, Globe, Mail, PlayCircle, ShieldCheck, Wallet } from "lucide-react";
import { LogoMark } from "@/components/logo";
import { Button, Card, Eyebrow, Notice } from "@/components/ui";
import { PRIVY_APP_ID, usePrivyAuth } from "@/lib/privy";
import { useSession } from "@/lib/session";
import { API_CONFIGURED, API_URL, DEV_BUILD, errorMessage, publicApi } from "@/lib/source";
import { SETTLEMENT_LABEL } from "@/lib/types";

export default function SignInRoute() {
  // useSearchParams needs a Suspense boundary for Next.js's static build.
  return (
    <Suspense>
      <SignInPage />
    </Suspense>
  );
}

function SignInPage() {
  const router = useRouter();
  const expired = useSearchParams().get("expired") === "1";
  const { ready, session, ended, startSample, signInWithStellar, signInWithPrivy } = useSession();
  const [busy, setBusy] = useState<"freighter" | "albedo" | "privy" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [apiPrivy, setApiPrivy] = useState<boolean | null>(null);
  const privy = usePrivyAuth().configured && apiPrivy === true;
  // Set while a sign-in picks where to go next, so the redirect below doesn't race it.
  const leaving = useRef(false);

  useEffect(() => {
    if (ready && session && !leaving.current) router.replace("/app");
  }, [ready, session, router]);

  useEffect(() => {
    // Email and Google need both halves: this build's Privy app ID and the API's.
    if (!PRIVY_APP_ID || !API_CONFIGURED) return;
    publicApi.methods().then(
      (m) => setApiPrivy(m.privy),
      () => setApiPrivy(false),
    );
  }, []);

  async function run(kind: "freighter" | "albedo" | "privy") {
    setBusy(kind);
    setError(null);
    leaving.current = true;
    try {
      if (kind !== "privy") {
        await signInWithStellar(kind);
        router.replace("/app");
      } else {
        const { account } = await signInWithPrivy();
        // No wallet yet: offer a passkey wallet (or Freighter) right away, so approving pay needs no extension.
        router.replace(account ? "/app" : "/app/wallet?welcome=1");
      }
    } catch (e) {
      leaving.current = false;
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1fr_1.05fr]">
      <div className="flex flex-col px-6 py-8 sm:px-12">
        <Link href="/" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
          <ArrowLeft className="size-4" aria-hidden /> Back to PayLine
        </Link>
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center py-12">
          <LogoMark className="size-11" />
          <h1 className="mt-8 text-3xl font-semibold tracking-tight">Sign in to PayLine</h1>
          {(expired || ended) && (
            <div className="mt-4">
              <Notice tone="warn">Your session ended. Sign in again.</Notice>
            </div>
          )}
          {!API_CONFIGURED ? (
            <div className="mt-6">
              <Notice tone="info">Signing in is off for now. Try the sample data below.</Notice>
            </div>
          ) : (
            <>
            <p className="mt-2 text-muted">
              {privy
                ? "Use email, Google or a Stellar testnet wallet."
                : "Use a Stellar testnet wallet. Signing in is free."}
            </p>

            <div className="mt-8 space-y-3">
              {privy && (
                <Button className="w-full" size="lg" onClick={() => run("privy")} busy={busy === "privy"} disabled={busy !== null && busy !== "privy"}>
                  <Mail className="size-4" aria-hidden /> Continue with email or Google
                </Button>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
                <Button
                  className="w-full"
                  size="lg"
                  variant={privy ? "secondary" : "primary"}
                  onClick={() => run("freighter")}
                  busy={busy === "freighter"}
                  disabled={busy !== null && busy !== "freighter"}
                >
                  <Wallet className="size-4" aria-hidden /> Freighter
                </Button>
                <Button className="w-full" size="lg" variant="secondary" onClick={() => run("albedo")} busy={busy === "albedo"} disabled={busy !== null && busy !== "albedo"}>
                  <Globe className="size-4" aria-hidden /> Albedo
                </Button>
              </div>
              <p className="text-xs text-muted">{privy ? "On a phone, use email or Albedo." : "On a phone, use Albedo."}</p>
            </div>

            {error && (
              <div className="mt-4">
                <Notice tone="bad">{error}</Notice>
              </div>
            )}
            </>
          )}

          <div className="my-8 flex items-center gap-4 text-xs text-faint">
            <span className="h-px flex-1 bg-line" /> or <span className="h-px flex-1 bg-line" />
          </div>

          {API_CONFIGURED && (
            <Link
              href="/demo#payroll"
              className="group flex w-full items-center gap-4 rounded-xl border border-line bg-card p-4 text-left transition-colors hover:border-ink/40"
            >
              <span className="grid size-10 place-items-center rounded-xl bg-canvas">
                <PlayCircle className="size-4" aria-hidden />
              </span>
              <span className="flex-1">
                <span className="block font-medium">Try it live, no sign-in</span>
                <span className="block text-sm text-muted">Run a real payroll on Stellar testnet.</span>
              </span>
            </Link>
          )}

          <button
            type="button"
            onClick={() => {
              startSample();
              router.replace("/app");
            }}
            className={`flex w-full items-center gap-2 text-sm text-muted hover:text-ink ${API_CONFIGURED ? "mt-4 justify-center" : "rounded-xl border border-dashed border-line-strong p-4"}`}
          >
            <Eye className="size-4" aria-hidden /> Explore the dashboard with sample data
          </button>

          <p className="mt-8 text-xs leading-relaxed text-faint">
            {API_CONFIGURED && DEV_BUILD && (
              <>
                Talking to <span className="font-mono">{API_URL}</span>.{" "}
              </>
            )}
            {SETTLEMENT_LABEL}.
          </p>
        </div>
      </div>

      <div className="relative hidden p-4 lg:block">
        <div className="relative flex h-full flex-col justify-end overflow-hidden rounded-[var(--radius-card)] bg-ink p-12 text-white">
          <div className="relative max-w-md">
            <Eyebrow className="text-sand">Why a wallet</Eyebrow>
            <p className="mt-4 text-3xl font-semibold leading-tight tracking-tight">
              Your key signs you in and approves money.
            </p>
            <p className="mt-4 text-white/65">Payroll and pay changes need your signature.</p>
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
