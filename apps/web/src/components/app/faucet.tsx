"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Check, Droplets } from "lucide-react";
import { Button, Card, CopyButton, Mono } from "@/components/ui";
import { shortAddress } from "@/lib/money";
import { TESTNET_USDC_ISSUER, accountReadiness, addUsdcTrustline, fundWithFriendbot, type AccountReadiness } from "@/lib/pay";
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
            {f.available ? "One claim a day." : "All given out today. Try again later."}
          </p>
        </>
      )}
      {error && <p className="mt-2 text-sm text-bad">{error}</p>}
    </div>
  );
}

/**
 * The two things a new Stellar wallet needs before USDC can reach it, done in the app: test XLM
 * from friendbot, then the USDC trustline signed in the person's own wallet. Without the trustline,
 * Circle's faucet and Circle CCTP can't deliver USDC to the account.
 */
function WalletReadySteps({ account }: { account: string }) {
  const { wallet } = useSession();
  const [ready, setReady] = useState<AccountReadiness | null>(null);
  const [busy, setBusy] = useState<"xlm" | "trust" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(async () => {
    try {
      setReady(await accountReadiness(account));
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [account]);
  useEffect(() => {
    void check();
  }, [check]);

  async function step(kind: "xlm" | "trust") {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "xlm") await fundWithFriendbot(account);
      else await addUsdcTrustline({ from: account, ...(wallet ? { wallet } : {}) });
      await check();
      window.dispatchEvent(new Event(BALANCES_CHANGED));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const done = <Check className="size-3.5 text-ok" aria-label="Done" />;
  return (
    <>
      <li>
        <span className="inline-flex items-center gap-2 font-medium">1. Get test XLM {ready?.exists && done}</span>
        <span className="block text-muted">For network fees. Free from Stellar&apos;s friendbot.</span>
        {ready && !ready.exists && (
          <Button size="sm" className="mt-2" onClick={() => void step("xlm")} busy={busy === "xlm"} disabled={busy !== null}>
            Get test XLM
          </Button>
        )}
      </li>
      <li>
        <span className="inline-flex items-center gap-2 font-medium">2. Let your wallet hold USDC {ready?.usdcTrustline && done}</span>
        <span className="block text-muted">
          Adds the USDC trustline (issuer <Mono>{shortAddress(TESTNET_USDC_ISSUER, 6)}</Mono>
          <CopyButton value={TESTNET_USDC_ISSUER} label="Copy the USDC issuer" />). Without it, USDC sent to you can&apos;t arrive.
        </span>
        {ready && !ready.usdcTrustline && (
          <Button size="sm" className="mt-2" onClick={() => void step("trust")} busy={busy === "trust"} disabled={busy !== null || !ready.exists}>
            Approve in your wallet
          </Button>
        )}
      </li>
      {error && <li className="text-bad">{error}</li>}
    </>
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
        Testnet coins are free and have no value.
      </p>
      {account && (
        <p className="mt-3 flex flex-wrap items-center gap-1 text-sm">
          <span className="text-muted">Your address:</span> <Mono>{shortAddress(account, 6)}</Mono>
          <CopyButton value={account} label="Copy your address" />
        </p>
      )}
      {contractWallet && <ClaimButton />}
      <ol className="mt-4 space-y-3 text-sm">
        {!contractWallet && account && <WalletReadySteps account={account} />}
        <li>
          <a href={USDC_FAUCET_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
            {contractWallet ? "Or use Circle's faucet" : "3. Get test USDC"} <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
          <span className="block text-muted">Pick Stellar Testnet and paste your address.</span>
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
