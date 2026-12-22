"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, Check, ExternalLink, RefreshCw, Wallet } from "lucide-react";
import { Countdown, ErrorPanel, formatDate, InlineError, LoadingCard, RateLines, RefreshNote, SettlementLine, SignerFeedback, TxLink, useSignAndSubmit } from "@/components/app/common";
import { BankReference } from "@/components/app/bank-reference";
import { Button, Card, CopyButton, cx, Mono, Notice, PageHeader, Row, StatusBadge } from "@/components/ui";
import { payFromWallet } from "@/lib/pay";
import { WALLET_NAMES } from "@/lib/wallet";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";
import { usdc } from "@/lib/money";
import type { Payout } from "@/lib/types";

const FLOW = [
  { key: "awaiting_funds", label: "Waiting for USDC" },
  { key: "funded", label: "Funded" },
  { key: "settled", label: "Receipt on-chain" },
  { key: "paying_bank", label: "Paying the bank" },
  { key: "paid", label: "Paid" },
] as const;

function Timeline({ payout }: { payout: Payout }) {
  const at = FLOW.findIndex((f) => f.key === payout.status);
  const off = at === -1;
  return (
    <ol className="grid gap-3 sm:grid-cols-5">
      {FLOW.map((f, i) => {
        const done = !off && i < at;
        const current = !off && i === at;
        return (
          <li key={f.key} className="flex items-center gap-3 sm:flex-col sm:items-start">
            <div className="flex w-full items-center gap-2">
              <span className={cx("grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold", done || (current && f.key === "paid") ? "bg-ok text-white" : current ? "bg-ink text-white" : "bg-canvas text-muted ring-1 ring-line-strong")}>
                {done || (current && f.key === "paid") ? <Check className="size-3.5" aria-hidden /> : i + 1}
              </span>
              {i < FLOW.length - 1 && <span className={cx("hidden h-px flex-1 sm:block", done ? "bg-ok" : "bg-line-strong")} />}
            </div>
            <span className={cx("text-sm", current ? "font-medium" : "text-muted")}>{f.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Pays the payout from the signed-in wallet: a Freighter or Albedo account sends one USDC
 * payment to the deposit address; a passkey wallet approves a USDC transfer that
 * the relayer sends. Either way the anchor sees the deposit by its address.
 */
function PayFromWallet({ payout, onSent }: { payout: Payout; onSent: () => void }) {
  const { session, source, account, wallet } = useSession();
  const signer = useSignAndSubmit();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentHash, setSentHash] = useState<string | null>(null);
  if (session?.mode !== "live") return <p className="text-sm text-muted">In sample mode nothing is paid. Sign in to pay from your wallet.</p>;
  if (!account) return <p className="text-sm text-muted">Link a Stellar wallet on the Wallet page to pay from here, or send from any testnet wallet below.</p>;
  if (sentHash) {
    return (
      <Notice tone="ok">
        Sent in <TxLink hash={sentHash} />. The anchor picks it up within a few seconds, then writes the receipt on-chain.
      </Notice>
    );
  }
  const passkey = account.startsWith("C");

  async function pay() {
    if (!source || !account) return;
    setBusy(true);
    setError(null);
    try {
      if (passkey) {
        const landed = await signer.run(await source.fundPayout(payout.id));
        if (landed) {
          setSentHash(landed.hash);
          onSent();
        }
      } else {
        setSentHash(await payFromWallet({ from: account, depositAddress: payout.funding.deposit_address, amount: payout.funding.amount, wallet: wallet ?? "freighter" }));
        onSent();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <Button onClick={() => void pay()} disabled={busy || signer.busy !== null}>
        <Wallet className="size-4" aria-hidden />
        {busy ? "Waiting for your approval…" : passkey ? `Pay ${usdc(payout.funding.amount, true)} USDC with your passkey` : `Pay ${usdc(payout.funding.amount, true)} USDC in ${WALLET_NAMES[wallet ?? "freighter"]}`}
      </Button>
      <SignerFeedback signer={signer} />
      <InlineError message={error} />
    </div>
  );
}

export default function PayoutDetail() {
  const { id } = useParams<{ id: string }>();
  const { session } = useSession();
  const data = useData(
    async (s) => {
      const payout = await s.payout(id);
      // The page still shows the payout when its receipt can't be read, and says why.
      const receipt = await s.receipt(id).then(
        (r) => ({ receipt: r, receiptError: null }),
        (e: unknown) => ({ receipt: null, receiptError: errorMessage(e) }),
      );
      return { payout, ...receipt };
    },
    [id],
  );

  const status = data.data?.payout.status;
  const { reload } = data;
  useEffect(() => {
    if (!status || ["paid", "refunded", "expired", "needs_support"].includes(status)) return;
    const timer = setInterval(reload, 8000);
    return () => clearInterval(timer);
  }, [status, reload]);

  if (data.error) return <ErrorPanel error={data.error} retry={data.reload} />;
  if (!data.data) return <LoadingCard rows={8} />;
  const { payout, receipt, receiptError } = data.data;
  const sample = session?.mode === "sample";

  return (
    <div className="space-y-8">
      <Link href="/app/payouts" className="inline-flex items-center gap-2 text-sm text-muted hover:text-ink">
        <ArrowLeft className="size-4" aria-hidden /> Payouts
      </Link>
      <PageHeader
        eyebrow={payout.x402 ? "Agent payout over x402" : "Payout"}
        title={payout.reference}
        description={
          <span className="inline-flex flex-wrap items-center gap-2">
            <Mono>{payout.id}</Mono> · created {formatDate(payout.created_at)}
          </span>
        }
        actions={<StatusBadge status={payout.status} />}
      />
      <SettlementLine className="-mt-4" />
      <RefreshNote error={data.refreshError} />

      <Card className="p-6">
        <Timeline payout={payout} />
        {payout.failure && (
          <div className="mt-5">
            <Notice tone="warn">{payout.failure}</Notice>
          </div>
        )}
      </Card>

      {payout.status === "awaiting_funds" && (
        <Card className="border-ink/10 p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold">Send the USDC to fund this payout</p>
              <p className="text-sm text-muted">Pay from your wallet here, or from any Stellar testnet wallet. Send exactly this amount; this address belongs to this payout alone.</p>
            </div>
            <Countdown until={payout.funding.funds_deadline} label="Funds due in" />
          </div>
          <div className="mt-5">
            <PayFromWallet payout={payout} onSent={reload} />
          </div>
          <div className="mt-5 grid gap-3 md:grid-cols-[2fr_1fr]">
            <div className="rounded-2xl bg-canvas p-4">
              <p className="text-xs text-muted">Deposit address (muxed)</p>
              <div className="mt-1 flex items-center gap-2">
                <Mono className="break-all">{payout.funding.deposit_address}</Mono>
                <CopyButton value={payout.funding.deposit_address} label="Copy deposit address" />
              </div>
            </div>
            <div className="rounded-2xl bg-canvas p-4">
              <p className="text-xs text-muted">Amount</p>
              <div className="mt-1 flex items-center gap-2">
                <span className="tabular font-semibold">{usdc(payout.funding.amount, true)} USDC</span>
                <CopyButton value={payout.funding.amount} label="Copy amount" />
              </div>
            </div>
          </div>
          <p className="mt-4 flex items-center gap-1.5 text-xs text-muted">
            <RefreshCw className="size-3.5" aria-hidden /> This page checks for the deposit every few seconds.
          </p>
        </Card>
      )}

      <div className="grid gap-6 lg:grid-cols-[1.2fr_1fr]">
        <Card className="p-6">
          <p className="font-semibold">Rate receipt</p>
          {receipt ? (
            <>
              <p className="mt-1 text-sm text-muted">{receipt.gap}</p>
              <div className="mt-4 rounded-2xl bg-canvas px-4 py-1">
                <RateLines
                  amountNgn={receipt.amount_ngn}
                  executedRate={receipt.executed_rate}
                  referenceRate={receipt.reference_rate}
                  referenceDate={receipt.reference_date}
                  gapBps={receipt.gap_bps}
                  feeUsdc={receipt.fee_usdc}
                  payUsdc={receipt.pay_usdc}
                  totalUsdc={receipt.total_usdc}
                />
              </div>
              <p className="mt-3 text-xs text-muted">Rate source: {receipt.reference_source}</p>
            </>
          ) : receiptError ? (
            <div className="mt-3">
              <Notice tone="warn">The receipt didn&apos;t load: {receiptError}. This page tries again with the payout.</Notice>
            </div>
          ) : (
            <p className="mt-2 text-sm text-muted">The receipt appears once the quote is read back.</p>
          )}
        </Card>

        <div className="space-y-6">
          {receipt && (
            <Card className="p-6">
              <p className="font-semibold">Bank account</p>
              <dl className="mt-2 divide-y divide-line/70">
                <Row label="Name">{receipt.bank.account_name}</Row>
                <Row label="Bank">{receipt.bank.name}</Row>
                <Row label="Account">{receipt.bank.account_number}</Row>
                <Row label="Bank reference"><BankReference value={receipt.bank_reference} /></Row>
              </dl>
            </Card>
          )}
          <Card className="p-6">
            <div className="flex items-center justify-between">
              <p className="font-semibold">On-chain proof</p>
              {receipt && <StatusBadge status={receipt.on_chain.state} />}
            </div>
            <dl className="mt-2 divide-y divide-line/70">
              <Row label="Deposit">
                <TxLink hash={payout.stellar_tx} />
              </Row>
              <Row label="Receipt written">
                <TxLink hash={payout.receipt?.tx} url={payout.receipt?.url} />
              </Row>
              {payout.refund_tx && (
                <Row label="Refund">
                  <TxLink hash={payout.refund_tx} />
                </Row>
              )}
              {receipt?.on_chain.call && (
                <Row label="Contract call">
                  <Mono>{receipt.on_chain.call}</Mono>
                </Row>
              )}
            </dl>
            {payout.receipt && (
              <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1">
                <Link href={sample ? "/receipt/sample" : `/receipt/${payout.id}`} className="inline-flex items-center gap-1.5 text-sm font-medium hover:underline">
                  Share receipt{sample ? " (sample)" : ""} <ExternalLink className="size-3.5" aria-hidden />
                </Link>
                <span className="text-xs text-muted">Anyone with the link sees the rate, the fee, the masked bank account and the on-chain proof.</span>
              </div>
            )}
          </Card>
        </div>
      </div>
    </div>
  );
}
