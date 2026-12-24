"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowDownToLine, Code2, FileText, KeyRound, LayoutGrid, Link2, LogOut, Menu, Send, Settings, Users, Wallet, WalletCards, X } from "lucide-react";
import { Logo } from "../logo";
import { cx, Mono } from "../ui";
import { useSession } from "@/lib/session";
import { usePrivyAuth } from "@/lib/privy";
import { errorMessage } from "@/lib/source";
import type { AccountKind, Me } from "@/lib/types";
import { AccountProvider, useAccount } from "@/lib/account";
import { shortAddress } from "@/lib/money";
import { SETTLEMENT_LABEL } from "@/lib/types";
import { WalletRegistryNotice } from "./wallet-registry";

const ITEM = {
  overview: { href: "/app", label: "Overview", icon: LayoutGrid },
  payouts: { href: "/app/payouts", label: "Payouts", icon: Send },
  payroll: { href: "/app/payroll", label: "Payroll", icon: WalletCards },
  team: { href: "/app/payees", label: "Team", icon: Users },
  payslips: { href: "/app/payslips", label: "Payslips", icon: FileText },
  myPay: { href: "/app/me", label: "My pay", icon: Wallet },
  wallet: { href: "/app/wallet", label: "Wallet", icon: KeyRound },
  fund: { href: "/app/fund", label: "Add from Base", icon: ArrowDownToLine },
  developers: { href: "/app/developers", label: "Developers", icon: Code2 },
  settings: { href: "/app/settings", label: "Settings", icon: Settings },
};

/** A business pays people; an individual gets paid. Agents and developers connect over MCP, x402 and API keys. */
const NAV: Record<AccountKind | "choosing", (typeof ITEM)[keyof typeof ITEM][]> = {
  business: [ITEM.overview, ITEM.payouts, ITEM.payroll, ITEM.team, ITEM.payslips, ITEM.wallet, ITEM.fund, ITEM.developers, ITEM.settings],
  individual: [ITEM.overview, ITEM.payouts, ITEM.myPay, ITEM.payslips, ITEM.wallet, ITEM.fund, ITEM.settings],
  choosing: [ITEM.overview, ITEM.settings],
};

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const path = usePathname();
  const { kind } = useAccount();
  return (
    <ul className="space-y-1">
      {NAV[kind ?? "choosing"].map(({ href, label, icon: Icon }) => {
        const active = href === "/app" ? path === "/app" : path.startsWith(href);
        return (
          <li key={href}>
            <Link
              href={href}
              onClick={() => onNavigate?.()}
              className={cx(
                "flex items-center gap-3 rounded-full px-4 py-2.5 text-sm font-medium transition-colors",
                active ? "bg-ink text-white" : "text-ink/70 hover:bg-ink/5 hover:text-ink",
              )}
            >
              <Icon className="size-4" aria-hidden />
              {label}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Offers the sign-in this account is missing: a wallet for email sessions, email or Google for wallet sessions. */
function LinkSignIn({ me, onLinked }: { me: Me; onLinked: () => void }) {
  const { session, linkPrivy } = useSession();
  const privy = usePrivyAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (session?.mode !== "live") return null;
  const has = (provider: "stellar" | "privy") => me.sign_in_methods.some((m) => m.provider === provider);
  const kind = !has("stellar") ? "wallet" : privy.configured && !has("privy") ? "email" : null;
  if (!kind) return null;

  async function link() {
    setBusy(true);
    setError(null);
    try {
      await linkPrivy();
      onLinked();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const style =
    "flex w-full items-center justify-center gap-2 rounded-full bg-ink py-2 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60";
  return (
    <div className="mt-3">
      {kind === "wallet" ? (
        // A passkey wallet (no extension) or Varial: the wallet page offers both.
        <Link href="/app/wallet" className={style}>
          <Link2 className="size-3.5" aria-hidden /> Link a Stellar wallet
        </Link>
      ) : (
        <button type="button" onClick={link} disabled={busy} className={style}>
          <Link2 className="size-3.5" aria-hidden /> {busy ? "Linking…" : "Add email or Google"}
        </button>
      )}
      {kind === "wallet" && <p className="mt-2 text-[0.7rem] leading-snug text-muted">Needed to approve money. A passkey works, with no extension.</p>}
      {error && <p className="mt-2 text-[0.7rem] leading-snug text-bad">{error}</p>}
    </div>
  );
}

function AccountCard() {
  const { session, account, signOut } = useSession();
  const router = useRouter();
  const { me } = useAccount();
  const sample = session?.mode === "sample";
  const subject = account ?? me.data?.sign_in_methods.find((m) => m.provider === "stellar")?.subject ?? null;
  const viaEmail = session?.mode === "live" && session.via === "privy";
  const [leaving, setLeaving] = useState<"here" | "everywhere" | null>(null);
  const [leaveError, setLeaveError] = useState<string | null>(null);

  async function leave(everywhere: boolean) {
    setLeaving(everywhere ? "everywhere" : "here");
    setLeaveError(null);
    try {
      await signOut({ everywhere });
      router.replace(sample ? "/" : "/sign-in");
    } catch (error) {
      // Only "everywhere" can fail: the person must know their other devices are still signed in.
      setLeaveError(`Not signed out on other devices: ${errorMessage(error)}`);
      setLeaving(null);
    }
  }
  return (
    <div className="rounded-[var(--radius-card)] border border-line bg-card p-3.5">
      <div className="flex items-center gap-3">
        <div className="bg-ink text-white grid size-9 shrink-0 place-items-center rounded-full text-xs font-semibold text-white">
          {(me.data?.organization.name ?? "P").slice(0, 1)}
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{me.data?.organization.name ?? "Your organization"}</p>
          <p className="truncate text-xs text-muted">
            {subject && !sample ? (
              <Link href="/app/wallet" className="hover:text-ink hover:underline" title={subject.startsWith("C") ? "Passkey wallet" : "Wallet"}>
                <Mono>{shortAddress(subject, 5)}</Mono>
                {subject.startsWith("C") ? " · passkey" : ""}
              </Link>
            ) : subject ? (
              <Mono>{shortAddress(subject, 5)}</Mono>
            ) : viaEmail ? (
              "Signed in with email or Google"
            ) : (
              "Signed in"
            )}
          </p>
        </div>
      </div>
      {me.data && <LinkSignIn me={me.data} onLinked={me.reload} />}
      <button
        type="button"
        disabled={leaving !== null}
        onClick={() => void leave(false)}
        className="mt-3 flex w-full items-center justify-center gap-2 rounded-full border border-line py-2 text-xs font-medium text-muted transition-colors hover:border-ink/30 hover:text-ink disabled:opacity-60"
      >
        <LogOut className="size-3.5" aria-hidden /> {sample ? "Leave sample mode" : leaving === "here" ? "Signing out…" : "Sign out"}
      </button>
      {!sample && (
        <button
          type="button"
          disabled={leaving !== null}
          onClick={() => void leave(true)}
          title="Ends your sessions on every phone and computer, this one included"
          className="mt-1.5 w-full py-1 text-xs text-muted underline-offset-2 hover:text-ink hover:underline disabled:opacity-60"
        >
          {leaving === "everywhere" ? "Signing out everywhere…" : "Sign out on every device"}
        </button>
      )}
      {leaveError && <p className="mt-1.5 text-center text-xs text-red-600">{leaveError}</p>}
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { ready, session, ended } = useSession();
  const router = useRouter();
  const path = usePathname();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (ready && !session) router.replace(ended ? "/sign-in?expired=1" : "/sign-in");
  }, [ready, session, ended, router]);

  useEffect(() => setOpen(false), [path]);

  if (!ready || !session) {
    return <div className="grid min-h-dvh place-items-center text-sm text-muted">Loading…</div>;
  }

  return (
    <AccountProvider>
      <Frame open={open} setOpen={setOpen}>
        {children}
      </Frame>
    </AccountProvider>
  );
}

/** Sends someone who hasn't chosen business or individual to the welcome step first. */
function Frame({ open, setOpen, children }: { open: boolean; setOpen: (open: boolean) => void; children: ReactNode }) {
  const { session } = useSession();
  const { me, kind, canChoose } = useAccount();
  const router = useRouter();
  const path = usePathname();
  const choosing = session?.mode === "live" && canChoose && kind === null;
  useEffect(() => {
    if (choosing && path !== "/app/welcome") router.replace("/app/welcome");
  }, [choosing, path, router]);
  const sample = session?.mode === "sample";
  // The welcome step comes before there is a dashboard: full screen, like sign-in.
  if (path === "/app/welcome") return <>{children}</>;
  // Live accounts wait for their account type, so the wrong menu never flashes up first.
  if (session?.mode === "live" && !me.data && !me.error) return <div className="min-h-dvh" aria-busy="true" />;
  if (choosing) return <div className="min-h-dvh" aria-busy="true" />;

  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[264px_1fr]">
      <aside className="sticky top-0 hidden h-dvh flex-col justify-between border-r border-line/80 bg-canvas px-4 py-6 lg:flex">
        <div>
          <div className="px-3">
            <Logo href="/app" />
          </div>
          <nav className="mt-9" aria-label="Dashboard">
            <NavLinks />
          </nav>
        </div>
        <AccountCard />
      </aside>

      <div className="min-w-0">
        <header className="sticky top-0 z-30 border-b border-line/80 bg-canvas/85 backdrop-blur">
          <div className="flex h-14 items-center gap-3 px-5 sm:px-8">
            <button type="button" className="grid size-9 place-items-center rounded-full hover:bg-ink/5 lg:hidden" onClick={() => setOpen(true)} aria-label="Open menu">
              <Menu className="size-5" />
            </button>
            <div className="lg:hidden">
              <Logo href="/app" />
            </div>
            <div className="ml-auto flex items-center gap-2 text-xs">
              {sample && (
                <span className="inline-flex items-center gap-2 whitespace-nowrap rounded-full border border-line bg-card px-3 py-1 text-muted">
                  <span className="size-1.5 rounded-full bg-warn" aria-hidden /> Sample data<span className="hidden lg:inline"> · nothing here is on-chain</span>
                </span>
              )}
              {!sample && (
                <span className="hidden items-center gap-1.5 whitespace-nowrap rounded-full border border-line bg-card px-3 py-1 text-muted md:inline-flex">
                  <span className="size-1.5 rounded-full bg-teal" aria-hidden /> {SETTLEMENT_LABEL}
                </span>
              )}
            </div>
          </div>
          {!sample && (
            <p className="flex items-center gap-1.5 border-t border-line/80 px-5 py-1.5 text-[0.7rem] text-muted sm:px-8 md:hidden">
              <span className="size-1.5 shrink-0 rounded-full bg-teal" aria-hidden /> {SETTLEMENT_LABEL}
            </p>
          )}
        </header>
        <main className="mx-auto min-w-0 max-w-6xl break-words px-5 py-8 sm:px-8 sm:py-10">
          <WalletRegistryNotice />
          {children}
        </main>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button type="button" className="absolute inset-0 bg-ink/30" aria-label="Close menu" onClick={() => setOpen(false)} />
          <div className="absolute inset-y-0 left-0 flex w-72 flex-col justify-between bg-canvas p-4">
            <div>
              <div className="flex items-center justify-between px-2">
                <Logo href="/app" />
                <button type="button" onClick={() => setOpen(false)} className="grid size-9 place-items-center rounded-full hover:bg-ink/5" aria-label="Close menu">
                  <X className="size-5" />
                </button>
              </div>
              <nav className="mt-8">
                <NavLinks onNavigate={() => setOpen(false)} />
              </nav>
            </div>
            <AccountCard />
          </div>
        </div>
      )}
    </div>
  );
}
