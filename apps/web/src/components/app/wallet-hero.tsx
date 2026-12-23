"use client";

import { useEffect } from "react";
import Link from "next/link";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { CopyButton, Mono } from "@/components/ui";
import { shortAddress, usdc } from "@/lib/money";
import { useData } from "@/lib/session";
import { errorMessage } from "@/lib/source";

/** The signed-in person's main wallet balance, first thing on the dashboard. A passkey wallet comes first. */
export function WalletHero({ title }: { title?: string } = {}) {
  const balances = useData((s) => s.balances());
  const { reload } = balances;
  useEffect(() => {
    window.addEventListener("payline:balances-changed", reload);
    return () => window.removeEventListener("payline:balances-changed", reload);
  }, [reload]);

  const wallets = [...(balances.data ?? [])].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "passkey_wallet" ? -1 : 1));
  const main = wallets[0];
  const others = wallets.slice(1);

  return (
    <div className="relative overflow-hidden rounded-[var(--radius-card)] bg-ink p-7 text-white">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-white/60">{title ?? (main?.kind === "passkey_wallet" ? "Passkey wallet balance" : "Wallet balance")}</p>
        <button
          type="button"
          onClick={reload}
          disabled={balances.loading}
          aria-label="Refresh balance"
          className="rounded-lg p-1.5 text-white/60 hover:bg-white/10 hover:text-white disabled:opacity-50"
        >
          <RefreshCw className={`size-4 ${balances.loading ? "animate-spin" : ""}`} aria-hidden />
        </button>
      </div>

      {balances.error && !balances.data ? (
        <p className="mt-3 text-white/70">Balance didn&apos;t load ({errorMessage(balances.error)}).</p>
      ) : !balances.data ? (
        <p className="mt-3 text-white/70">Reading Stellar testnet…</p>
      ) : !main ? (
        <p className="mt-3 text-white/80">
          No wallet yet.{" "}
          <Link href="/app/wallet" className="font-medium text-white underline">
            Set one up
          </Link>
        </p>
      ) : (
        <>
          <p className="tabular mt-3 text-4xl font-semibold tracking-tight [overflow-wrap:anywhere] sm:text-5xl">
            {main.usdc === null ? "0.00" : usdc(main.usdc)} <span className="text-2xl text-white/60">USDC</span>
          </p>
          <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-white/70">
            <span className="inline-flex items-center gap-1">
              <Mono>{shortAddress(main.address, 6)}</Mono>
              <span className="[&_button]:text-white/60 [&_button:hover]:bg-white/10 [&_button:hover]:text-white">
                <CopyButton value={main.address} label="Copy wallet address" />
              </span>
            </span>
            <span>{main.kind === "passkey_wallet" ? "Network fees paid by PayLine" : `${main.xlm === null ? "0" : Number(main.xlm).toFixed(2)} XLM for fees`}</span>
            <Link href="/app/fund" className="inline-flex items-center gap-1 font-medium text-white hover:underline">
              Add USDC from Base <ArrowUpRight className="size-3.5" aria-hidden />
            </Link>
            {main.url !== "#" && (
              <a href={main.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
                View on explorer <ArrowUpRight className="size-3.5" aria-hidden />
              </a>
            )}
          </div>
          {others.map((w) => (
            <p key={w.address} className="mt-3 text-sm text-white/60">
              Stellar wallet <Mono>{shortAddress(w.address, 4)}</Mono>: {w.usdc === null ? "no USDC yet" : `${usdc(w.usdc)} USDC`}, {w.xlm === null ? "0" : Number(w.xlm).toFixed(2)} XLM
            </p>
          ))}
        </>
      )}
    </div>
  );
}
