"use client";

import { useEffect } from "react";
import Link from "next/link";
import { ArrowUpRight, Coins, RefreshCw } from "lucide-react";
import { Card, CopyButton, Mono } from "@/components/ui";
import { useData } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import { shortAddress, usdc } from "@/lib/money";
import type { WalletBalance } from "@/lib/types";

const KIND: Record<WalletBalance["kind"], string> = { passkey_wallet: "Passkey wallet", stellar_account: "Stellar wallet" };

/** What each of the signed-in person's wallets holds on Stellar testnet, read live from the chain. */
export function BalancesCard({ title = "Your wallet balances" }: { title?: string }) {
  const balances = useData((s) => s.balances());
  const { reload } = balances;
  // The faucet card on the same page says when it sent USDC, so the new balance shows without a tap.
  useEffect(() => {
    const again = () => reload();
    window.addEventListener("payline:balances-changed", again);
    return () => window.removeEventListener("payline:balances-changed", again);
  }, [reload]);
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-center justify-between gap-3">
        <p className="flex items-center gap-2 text-sm font-medium text-muted">
          <Coins className="size-3.5" aria-hidden /> {title}
        </p>
        <button
          type="button"
          onClick={balances.reload}
          disabled={balances.loading}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted hover:bg-canvas hover:text-ink disabled:opacity-50"
        >
          <RefreshCw className={`size-3.5 ${balances.loading ? "animate-spin" : ""}`} aria-hidden /> Refresh
        </button>
      </div>

      {balances.error ? (
        <p className="mt-3 text-sm text-muted">Balances didn&apos;t load ({errorMessage(balances.error)}).</p>
      ) : !balances.data ? (
        <p className="mt-3 text-sm text-muted">Reading Stellar testnet…</p>
      ) : balances.data.length === 0 ? (
        <p className="mt-3 text-sm text-muted">
          No wallet yet.{" "}
          <Link href="/app/wallet" className="font-medium text-ink hover:underline">
            Set one up
          </Link>{" "}
          to hold USDC and approve payments.
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-line">
          {balances.data.map((w) => (
            <li key={w.address} className="py-3 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="font-medium">{KIND[w.kind]}</span>
                <span className="inline-flex items-center gap-1 text-muted">
                  <Mono>{shortAddress(w.address, 6)}</Mono>
                  <CopyButton value={w.address} label="Copy wallet address" />
                  {w.url !== "#" && (
                    <a href={w.url} target="_blank" rel="noreferrer" aria-label="View on explorer" className="rounded p-1 hover:bg-canvas hover:text-ink">
                      <ArrowUpRight className="size-3.5" aria-hidden />
                    </a>
                  )}
                </span>
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-3">
                <Amount label="USDC" value={w.usdc} missing={w.kind === "stellar_account" ? "Add USDC first" : "0"} />
                <Amount label="XLM" value={w.xlm} missing="Not funded yet" />
              </dl>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Amount({ label, value, missing }: { label: string; value: string | null; missing: string }) {
  return (
    <div className="min-w-0 rounded-xl bg-canvas px-3 py-2">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="tabular mt-0.5 truncate font-semibold">{value === null ? <span className="text-sm font-normal text-muted">{missing}</span> : usdc(value)}</dd>
    </div>
  );
}
