"use client";

import { useEffect } from "react";
import { LogoMark } from "@/components/logo";
import { Button, ButtonLink } from "@/components/ui";

/** Any page that throws while rendering lands here instead of a blank screen. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main className="grid min-h-dvh place-items-center px-6 py-16 text-center">
      <div className="max-w-md">
        <LogoMark className="mx-auto size-11" />
        <h1 className="mt-8 text-3xl font-semibold tracking-tight">Something went wrong on this page</h1>
        <p className="mt-3 text-muted">Nothing was signed or sent from it. Try again, or go back to the start.</p>
        {error.digest && <p className="mt-2 font-mono text-xs text-faint">Reference {error.digest}</p>}
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Button onClick={reset}>Try again</Button>
          <ButtonLink href="/" variant="secondary">
            PayLine home
          </ButtonLink>
        </div>
      </div>
    </main>
  );
}
