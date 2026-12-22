"use client";

import { BalancesCard } from "@/components/app/balances";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { ExternalLink, Fingerprint, Wallet } from "lucide-react";
import { AddressLine, ErrorPanel, LoadingCard, SectionTitle, SignerFeedback, useSignAndSubmit } from "@/components/app/common";
import { WalletSetup } from "@/components/app/wallet-setup";
import { Button, Card, Field, Input, Notice, PageHeader, Row } from "@/components/ui";
import { useData, useSession } from "@/lib/session";
import { WALLET_NAMES } from "@/lib/wallet";
import { usdc } from "@/lib/money";
import { errorMessage } from "@/lib/source";

const LIMIT = /^\d{1,7}(\.\d{1,7})?$/;

function PasskeyWalletCard() {
  const { source } = useSession();
  const wallet = useData((s) => s.passkeyWallet());
  const signer = useSignAndSubmit();
  const [limit, setLimit] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Set from the click until the answer, so a second click can't prepare a second transaction.
  const [preparing, setPreparing] = useState(false);

  if (wallet.error) return <ErrorPanel error={wallet.error} retry={wallet.reload} />;
  if (!wallet.data) return <LoadingCard rows={4} />;
  const w = wallet.data;

  async function change() {
    if (!source || preparing) return;
    if (!LIMIT.test(limit.trim()) || Number(limit) <= 0) return setError("Enter the new daily limit in USDC, such as 100 or 250.50.");
    setError(null);
    setSaved(false);
    setPreparing(true);
    try {
      const tx = await source.setPasskeyWalletLimit(limit.trim());
      if (await signer.run(tx)) {
        setSaved(true);
        setLimit("");
        wallet.reload();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setPreparing(false);
    }
  }

  return (
    <div className="space-y-6">
      <Card className="p-6">
        <div className="flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-xl bg-ink text-white">
            <Fingerprint className="size-5" aria-hidden />
          </span>
          <div>
            <p className="font-medium">Passkey wallet</p>
            <p className="text-sm text-muted">Approves with the passkey on the device that made it.</p>
          </div>
        </div>
        <dl className="mt-5 divide-y divide-line/70">
          <Row label="Wallet address">
            <AddressLine address={w.contract_id} />
          </Row>
          <Row label="Daily spending limit">{w.spending_limit ? `${usdc(w.spending_limit.usdc, true)} USDC${w.spending_limit.per_day ? " per day" : ""}` : "Not read yet"}</Row>
          <Row label="Network">Stellar testnet</Row>
          {w.deploy_tx && (
            <Row label="Made in">
              <a href={`https://stellar.expert/explorer/testnet/tx/${w.deploy_tx}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline">
                Transaction <ExternalLink className="size-3" aria-hidden />
              </a>
            </Row>
          )}
        </dl>
      </Card>

      <div>
        <SectionTitle>Change the daily limit</SectionTitle>
        <Card className="space-y-4 p-6">
          <p className="text-sm text-muted">
            The limit caps the USDC this wallet itself can send out in a day, and the chain checks it. It is not a cap on what anyone is paid. Only your passkey can change it.
          </p>
          <Field label="New daily limit (USDC)">
            <Input value={limit} onChange={(e) => setLimit(e.target.value)} inputMode="decimal" placeholder={w.spending_limit?.usdc ?? "100"} className="tabular" />
          </Field>
          <Button onClick={() => void change()} busy={preparing || signer.busy !== null}>
            <Fingerprint className="size-4" aria-hidden /> Approve with passkey
          </Button>
          <SignerFeedback signer={signer} error={error} />
          {saved && <Notice tone="ok">Saved on chain. The new limit applies from now.</Notice>}
        </Card>
      </div>
    </div>
  );
}

function WalletPage() {
  const { session, account, wallet } = useSession();
  const router = useRouter();
  const welcome = useSearchParams().get("welcome") === "1";

  if (!session) return <LoadingCard rows={4} />;
  if (session.mode === "sample") {
    return (
      <div className="space-y-8">
        <PageHeader back={{ href: "/app", label: "Overview" }} eyebrow="Account" title="Wallet" />
        <Notice tone="info">Sample mode has no wallet of its own. Sign in with email or Google to make a passkey wallet, or with Freighter or Albedo.</Notice>
      </div>
    );
  }

  if (!account) {
    return (
      <div className="space-y-8">
        <PageHeader
          back={{ href: "/app", label: "Overview" }}
          eyebrow={welcome ? "One more step" : "Account"}
          title="Set up approvals"
          description="You signed in with email or Google. Approving money, such as accepting an invite or choosing where your pay goes, needs a Stellar wallet's signature. Pick one."
          actions={
            welcome ? (
              <Link href="/app" className="text-sm text-muted hover:text-ink hover:underline">
                Skip for now
              </Link>
            ) : undefined
          }
        />
        <WalletSetup onDone={() => router.replace(welcome ? "/app" : "/app/wallet")} />
      </div>
    );
  }

  if (account.startsWith("C")) {
    return (
      <div className="space-y-8">
        <PageHeader back={{ href: "/app", label: "Overview" }} eyebrow="Account" title="Wallet" description="The wallet that signs for this account." />
        <PasskeyWalletCard />
        <BalancesCard title="What it holds" />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <PageHeader back={{ href: "/app", label: "Overview" }} eyebrow="Account" title="Wallet" description="The wallet that signs for this account." />
      <Card className="p-6">
        <div className="flex items-center gap-3">
          <span className="grid size-10 place-items-center rounded-xl bg-canvas">
            <Wallet className="size-5" aria-hidden />
          </span>
          <div>
            <p className="font-medium">{WALLET_NAMES[wallet ?? "freighter"]} wallet</p>
            <p className="text-sm text-muted">
              <AddressLine address={account} />
            </p>
          </div>
        </div>
      </Card>
      <BalancesCard title="What it holds" />
    </div>
  );
}

export default function WalletRoute() {
  // useSearchParams needs a Suspense boundary for Next.js's static build.
  return (
    <Suspense fallback={<LoadingCard rows={4} />}>
      <WalletPage />
    </Suspense>
  );
}
