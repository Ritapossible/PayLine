"use client";

import { useEffect, useState } from "react";
import { Fingerprint, Globe, ShieldCheck, Wallet } from "lucide-react";
import { Button, Card, Field, Input, Notice } from "../ui";
import { InlineError } from "./common";
import { useSession } from "@/lib/session";
import { passkeysSupported } from "@/lib/passkey";
import type { WalletKind } from "@/lib/wallet";
import { errorMessage, publicApi } from "@/lib/source";

/** The daily limit a new passkey wallet starts with, in USDC. The owner can change it later. */
export const DEFAULT_DAILY_LIMIT_USDC = "100";
const LIMIT = /^\d{1,7}(\.\d{1,7})?$/;

let methods: Promise<boolean> | null = null;

/** True once the API offers passkey wallets and this browser can make passkeys. Null while checking. */
export function usePasskeyWallets(): boolean | null {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!passkeysSupported()) {
      setAvailable(false);
      return;
    }
    // Cache an answer, never a failure: a blip in one visit is asked again on the next mount.
    methods ??= publicApi.methods().then(
      (m) => m.passkey_wallet === true,
      () => {
        methods = null;
        return false;
      },
    );
    let cancelled = false;
    void methods.then((ok) => !cancelled && setAvailable(ok));
    return () => {
      cancelled = true;
    };
  }, []);
  return available;
}

/**
 * The two ways an email or Google account gets something that can approve
 * money: a passkey wallet made here (no extension), or an existing Freighter
 * wallet. Shown right after sign-up, on the wallet page and on My pay.
 */
export function WalletSetup({ onDone }: { onDone?: () => void }) {
  const { createPasskeyWallet, linkStellarWallet } = useSession();
  const passkeys = usePasskeyWallets();
  const [limit, setLimit] = useState(DEFAULT_DAILY_LIMIT_USDC);
  const [busy, setBusy] = useState<"passkey" | WalletKind | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "passkey" | WalletKind) {
    if (kind === "passkey" && !LIMIT.test(limit.trim())) return setError("Enter the daily limit in USDC, such as 100 or 250.50.");
    if (kind === "passkey" && Number(limit) <= 0) return setError("The daily limit must be more than 0 USDC.");
    setBusy(kind);
    setError(null);
    try {
      await (kind === "passkey" ? createPasskeyWallet(limit.trim()) : linkStellarWallet(kind));
      onDone?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="flex flex-col p-6">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl bg-ink text-white">
              <Fingerprint className="size-5" aria-hidden />
            </span>
            <div>
              <p className="font-medium">Create a passkey wallet</p>
              <p className="text-sm text-muted">No extension. Approve with your fingerprint, face or screen lock.</p>
            </div>
          </div>
          <ul className="mt-5 space-y-2 text-sm text-muted">
            <li>A Stellar testnet smart wallet whose only owner is a passkey on this device.</li>
            <li>PayLine pays its network fees and can never sign for it.</li>
            <li>Your browser asks you twice: once to make the passkey, once to check that it signs.</li>
          </ul>
          {passkeys === false ? (
            <div className="mt-5">
              <Notice tone="info">Passkey wallets aren&apos;t available here yet. Link Freighter or Albedo instead.</Notice>
            </div>
          ) : (
            <div className="mt-5 flex flex-1 flex-col justify-end gap-4">
              <Field
                label="Daily spending limit (USDC)"
                hint="The most USDC this wallet itself can send out in a day, checked on chain. It doesn't limit what you're paid. You can change it later with your passkey."
              >
                <Input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="decimal" className="tabular" />
              </Field>
              <Button onClick={() => void run("passkey")} busy={busy === "passkey"} disabled={busy !== null || passkeys === null}>
                <Fingerprint className="size-4" aria-hidden /> Create passkey wallet
              </Button>
            </div>
          )}
        </Card>

        <Card className="flex flex-col p-6">
          <div className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl bg-canvas">
              <Wallet className="size-5" aria-hidden />
            </span>
            <div>
              <p className="font-medium">Link a Stellar wallet</p>
              <p className="text-sm text-muted">Already have a Stellar wallet? Use it instead.</p>
            </div>
          </div>
          <p className="mt-5 text-sm text-muted">
            Your wallet signs a one-time challenge to prove it is yours. Nothing is sent and no fee is charged. Freighter is a desktop extension (switch it
            to Testnet first); Albedo opens in a new window and works in any browser, phones included.
          </p>
          <div className="mt-5 grid flex-1 content-end gap-3 sm:grid-cols-2">
            <Button variant="secondary" onClick={() => void run("freighter")} busy={busy === "freighter"} disabled={busy !== null}>
              <Wallet className="size-4" aria-hidden /> Freighter
            </Button>
            <Button variant="secondary" onClick={() => void run("albedo")} busy={busy === "albedo"} disabled={busy !== null}>
              <Globe className="size-4" aria-hidden /> Albedo
            </Button>
          </div>
        </Card>
      </div>
      <InlineError message={error} />
      <p className="flex items-start gap-2 text-xs text-muted">
        <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        Stellar testnet only. Either wallet becomes the address that owns your pay settings, and only its signature can change where your pay goes.
      </p>
    </div>
  );
}
