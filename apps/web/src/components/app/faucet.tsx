"use client";

import { ArrowUpRight, Droplets } from "lucide-react";
import { Card, CopyButton, Mono } from "@/components/ui";
import { shortAddress } from "@/lib/money";

/** Circle's testnet USDC on Stellar: the asset PayLine settles in. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const XLM_FAUCET_URL = "https://lab.stellar.org/account/fund?$=network$id=testnet";
export const USDC_FAUCET_URL = "https://faucet.circle.com";

/** Where a newcomer gets free testnet XLM and USDC. Testnet coins have no value. */
export function FaucetCard({ account }: { account: string | null }) {
  const contractWallet = account?.startsWith("C") ?? false;
  return (
    <Card className="p-4 sm:p-5">
      <p className="flex items-center gap-2 text-xs font-medium uppercase tracking-[0.12em] text-muted">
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
              In Freighter, add the asset USDC issued by <Mono>{shortAddress(TESTNET_USDC_ISSUER, 6)}</Mono>
              <CopyButton value={TESTNET_USDC_ISSUER} label="Copy the USDC issuer" /> so your account can hold it.
            </span>
          </li>
        )}
        <li>
          <a href={USDC_FAUCET_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">
            {contractWallet ? "Get test USDC" : "3. Get test USDC"} <ArrowUpRight className="size-3.5" aria-hidden />
          </a>
          <span className="block text-muted">Circle&apos;s faucet: pick Stellar Testnet and paste your address.</span>
        </li>
      </ol>
    </Card>
  );
}
