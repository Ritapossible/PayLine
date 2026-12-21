import type { Metadata } from "next";
import { LogoMark } from "@/components/logo";
import { ButtonLink } from "@/components/ui";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center px-6 py-16 text-center">
      <div className="max-w-md">
        <LogoMark className="mx-auto size-11" />
        <h1 className="mt-8 text-3xl font-semibold tracking-tight">This page isn&apos;t here</h1>
        <p className="mt-3 text-muted">The link may be old or mistyped. A payout&apos;s receipt link is the one its sender shared.</p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <ButtonLink href="/">PayLine home</ButtonLink>
          <ButtonLink href="/app" variant="secondary">
            Dashboard
          </ButtonLink>
        </div>
      </div>
    </main>
  );
}
