"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Droplets } from "lucide-react";
import { Button, Card, CopyButton, Mono } from "@/components/ui";
import { shortAddress } from "@/lib/money";
import { TESTNET_USDC_ISSUER } from "@/lib/pay";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import type { FaucetClaim } from "@/lib/types";

/** Tells the balances card on the same page to read the chain again. */
export const BALANCES_CHANGED = "payline:balances-changed";

const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { weekday: "short", hour: "2-digit", minute: "2-digit" });

/**
 * One tap for test USDC, for passkey wallets: Circle's faucet pays ordinary
 * Stellar accounts (G...), not contract wallets (C...). The server picks the
 * wallet and the amount and allows one claim a day; this only asks.
 */
function ClaimButton() {
  const { source } = useSession();
  const state = useData((s) => s.faucet());
  const [busy, setBusy] = useState(false);
  const [claimed, setClaimed] = useState<FaucetClaim | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!state.data || !state.data.wallet) return null;
  const f = state.data;

  async function claim() {
    if (!source) return;
    setBusy(true);
    setError(null);
    try {
      const c = await source.claimFaucet();
      setClaimed(c);
      window.dispatchEvent(new Event(BALANCES_CHANGED));
      state.reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const amount = Number(f.amount_usdc).toLocaleString("en", { maximumFractionDigits: 2 });
  return (
    <div className="mt-4 rounded-[var(--radius-panel)] border border-line bg-canvas p-4">
      {claimed ? (
        <p className="text-sm">
          <span className="font-medium">{Number(claimed.amount_usdc).toLocaleString("en", { maximumFractionDigits: 2 })} test USDC sent to your passkey wallet.</span>{" "}
          <a href={claimed.tx_url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-muted hover:text-ink hover:underline">
            View on Stellar Expert <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
          <span className="mt-1 block text-muted">You can claim again after {when(claimed.next_claim_at)}.</span>
        </p>
      ) : f.next_claim_at ? (
        <p className="text-sm text-muted">You got today&apos;s test USDC. You can claim again after {when(f.next_claim_at)}.</p>
      ) : (
        <>
          <Button size="sm" onClick={claim} busy={busy} disabled={busy || !f.available}>
            <Droplets className="size-3.5" aria-hidden /> Get {amount} test USDC
          </Button>
          <p className="mt-2 text-sm text-muted">
            {f.available ? "Sent straight to your passkey wallet. One claim a day." : "The faucet has given out today's test USDC. Try again later, or use Circle's faucet below."}
          </p>
        </>
      )}
      {error && <p className="mt-2 text-sm text-bad">{error}</p>}
    </div>
  );
}

export const XLM_FAUCET_URL = "https://lab.stellar.org/account/fund?$=network$id=testnet";
export const USDC_FAUCET_URL = "https://faucet.circle.com";

/** Where a newcomer gets free testnet XLM and USDC. Testnet coins have no value. */
export function FaucetCard({ account }: { account: string | null }) {
  const contractWallet = account?.startsWith("C") ?? false;
  return (
    <Card className="p-4 sm:p-5">
      <p className="flex items-center gap-2 text-sm font-medium text-muted">
        <Droplets className="size-3.5" aria-hidden /> Free testnet funds
      </p>
      <p className="mt-2 text-sm text-muted">
        PayLine runs on Stellar testnet, so the coins are free and have no value. Claim some to try a payout or a payroll run.
      </p>
      {account && (
        <p className="mt-3 flex flex-wrap items-center gap-1 text-sm">
          <span className="text-muted">Your address:</span> <Mono>{shortAddress(account, 6)}</Mono>
          <CopyButton value={account} label="Copy your address" />
        </p>
      )}
      {contractWallet && <ClaimButton />}
      <ol className="mt-4 space-y-3 text-sm">
        {!contractWallet && (
          <li>
            <a href={XLM_FAUCET_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
              1. Get test XLM <ArrowUpRight className="size-3.5" aria-hidden />
            </a>
            <span className="block text-muted">Stellar Lab&apos;s friendbot funds your address for network fees. A passkey wallet doesn&apos;t need this: PayLine pays its fees.</span>
          </li>
        )}
        {!contractWallet && (
          <li>
            <span className="font-medium">2. Add USDC to your wallet</span>
            <span className="block text-muted">
              In your wallet (Freighter or Albedo), add the asset USDC issued by <Mono>{shortAddress(TESTNET_USDC_ISSUER, 6)}</Mono>
              <CopyButton value={TESTNET_USDC_ISSUER} label="Copy the USDC issuer" /> so your account can hold it.
            </span>
          </li>
        )}
        <li>
          <a href={USDC_FAUCET_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
            {contractWallet ? "Or use Circle's faucet" : "3. Get test USDC"} <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
          <span className="block text-muted">Circle&apos;s faucet: pick Stellar Testnet and paste your address.</span>
          {contractWallet && (
            <span className="mt-1 block text-muted">
              Your passkey wallet&apos;s address starts with C. If the faucet won&apos;t take it, claim the USDC to any Stellar testnet account (G…) and send it
              on to this address, or try PayLine with{" "}
              <Link href="/demo#payroll" className="font-medium text-ink hover:underline">
                the demo payroll
              </Link>
              , which needs no USDC of your own.
            </span>
          )}
        </li>
      </ol>
    </Card>
  );
}
