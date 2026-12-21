import { headers } from "next/headers";
import { PrivyAuthProvider } from "@/lib/privy";
import { SessionProvider } from "@/lib/session";

/**
 * Sign-in and the dashboard share one session. Only these routes load the
 * session and Privy code, so the marketing pages, /demo and public receipts
 * stay light. They render per request so Next.js can put the middleware's
 * CSP nonce on every script (see src/middleware.ts).
 */
export default async function SessionLayout({ children }: { children: React.ReactNode }) {
  await headers();
  return (
    <PrivyAuthProvider>
      <SessionProvider>{children}</SessionProvider>
    </PrivyAuthProvider>
  );
}
