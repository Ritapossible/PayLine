"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { LogoMark } from "@/components/logo";
import { Button, Field, Input, Notice, cx } from "@/components/ui";
import { useAccount } from "@/lib/account";
import { shortAddress } from "@/lib/money";
import { useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import type { AccountKind } from "@/lib/types";


/** The 800px copy of a welcome photo (public/photos/*-800.jpg), for phones and narrow panels. */
const small = (src: string) => src.replace(/\.jpg$/, "-800.jpg");

const OPTIONS: { kind: AccountKind; title: string; body: string }[] = [
  { kind: "business", title: "For a business", body: "Pay staff and contractors, and invite them by email." },
  { kind: "individual", title: "For myself", body: "Get paid by an employer, and send naira to any Nigerian bank." },
];

/** The photo beside the form follows the choice. */
const PHOTOS: Record<AccountKind | "none", { src: string; alt: string; position: string; line: string; sub: string }> = {
  none: {
    src: "/photos/welcome.jpg",
    alt: "A smiling young woman at her laptop in a bright room, one fist raised in celebration",
    position: "50% 35%",
    line: "Payroll for Nigerian teams, settled on Stellar.",
    sub: "Naira to any bank account, USDC to anyone who wants it.",
  },
  business: {
    src: "/photos/welcome-business.jpg",
    alt: "A business owner smiling at her desk in a bright office with plants",
    position: "50% 40%",
    line: "Pay the whole team in one approval.",
    sub: "Each person chooses their own bank and split. You can't redirect anyone's pay.",
  },
  individual: {
    src: "/photos/welcome-individual.jpg",
    alt: "A smiling woman on a phone call with her laptop on her knees",
    position: "50% 30%",
    line: "Your pay, on your terms.",
    sub: "Choose how much lands in your bank and how much stays in USDC.",
  },
};

export default function WelcomePage() {
  const { source, account, signOut } = useSession();
  const { me, kind: saved, canChoose, chose } = useAccount();
  const router = useRouter();
  const [kind, setKind] = useState<AccountKind | null>(null);
  const [company, setCompany] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const photo = PHOTOS[kind ?? "none"];
  const who = me.data?.email ?? (account ? shortAddress(account, 5) : null);
  // Approving money needs a wallet: without one, making it is step 2.
  const walletStep = !account;
  const leaving = useRef(false);

  // Already chosen (or an API without account types): nothing to ask here.
  useEffect(() => {
    if (leaving.current || !me.data) return;
    if (saved !== null || !canChoose) router.replace("/app");
  }, [me.data, saved, canChoose, router]);

  async function done() {
    if (!source || !kind) return;
    setBusy(true);
    setError(null);
    try {
      if (kind === "business") await source.renameOrganization(company.trim());
      await source.setAccountKind(kind);
      leaving.current = true;
      // The dashboard follows the choice at once, before the account reloads.
      chose(kind);
      router.replace(walletStep ? "/app/wallet?welcome=1" : "/app");
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1fr_1.05fr]">
      <div className="flex flex-col px-6 py-8 sm:px-12">
        <div className="flex items-center justify-between">
          <Link href="/" aria-label="PayLine home">
            <LogoMark className="size-9" />
          </Link>
          <Link href="/" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
            <ArrowLeft className="size-4" aria-hidden /> Back to PayLine
          </Link>
        </div>
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center py-10">
          <div className="relative mb-8 h-40 overflow-hidden rounded-[var(--radius-card)] bg-canvas lg:hidden">
            <img src={small(photo.src)} alt={photo.alt} className="absolute inset-0 size-full object-cover" style={{ objectPosition: photo.position }} />
          </div>

          {walletStep && <p className="text-sm text-muted">Step 1 of 2</p>}
          <h1 className="mt-2 text-3xl font-semibold tracking-tight">How will you use PayLine?</h1>
          <p className="mt-2 text-muted">We&apos;ll set up your dashboard for it. You can change this later in Settings.</p>

          <div role="radiogroup" aria-label="Account type" className="mt-8 space-y-3">
            {OPTIONS.map((o) => {
              const on = kind === o.kind;
              return (
                <button
                  key={o.kind}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setKind(o.kind)}
                  className={cx(
                    "flex w-full items-start gap-4 rounded-xl border bg-card p-4 text-left transition-colors",
                    on ? "border-ink ring-1 ring-ink" : "border-line hover:border-ink/40",
                  )}
                >
                  <span className={cx("mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border", on ? "border-ink" : "border-line")} aria-hidden>
                    {on && <span className="size-2.5 rounded-full bg-ink" />}
                  </span>
                  <span>
                    <span className="block font-medium">{o.title}</span>
                    <span className="mt-0.5 block text-sm text-muted">{o.body}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {kind === "business" && (
            <div className="mt-6">
              <Field label="Business name" hint="Shown to the people you invite.">
                <Input value={company} onChange={(e) => setCompany(e.target.value)} placeholder="Adaeze Foods Ltd" maxLength={100} autoFocus />
              </Field>
            </div>
          )}

          {error && (
            <div className="mt-4">
              <Notice tone="bad">{error}</Notice>
            </div>
          )}

          <Button className="mt-8 w-full" size="lg" onClick={() => void done()} busy={busy} disabled={!kind || busy || (kind === "business" && !company.trim())}>
            Continue
          </Button>

          {who && (
            <p className="mt-6 text-center text-sm text-muted">
              Signed in as <span className="text-ink">{who}</span>.{" "}
              <button type="button" className="underline-offset-4 hover:text-ink hover:underline" onClick={() => void signOut().then(() => router.replace("/sign-in"))}>
                Not you?
              </button>
            </p>
          )}
        </div>
      </div>

      <div className="hidden p-4 lg:block">
        <div className="relative h-full overflow-hidden rounded-[var(--radius-card)] bg-ink">
          <img key={photo.src} src={photo.src} srcSet={`${small(photo.src)} 800w, ${photo.src} 1400w`} sizes="50vw" alt={photo.alt} className="absolute inset-0 size-full object-cover" style={{ objectPosition: photo.position }} />
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/30 to-transparent p-12 pt-32 text-white">
            <p className="max-w-md text-2xl font-semibold tracking-tight">{photo.line}</p>
            <p className="mt-2 max-w-md text-white/80">{photo.sub}</p>
          </div>
        </div>
      </div>
    </div>
  );
}
