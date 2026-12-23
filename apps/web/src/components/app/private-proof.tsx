"use client";

import { useEffect, useState } from "react";
import { Check, EyeOff, ShieldCheck, X } from "lucide-react";
import { Button, Card, CopyButton, Notice } from "@/components/ui";
import { useSession } from "@/lib/session";
import { API_URL, errorMessage } from "@/lib/source";
import { ngn } from "@/lib/money";
import { defaultRanges, newContext, tampered, type PrivateProof, type ProofRanges } from "@/lib/private-proof";
import type { ReceiptClaim } from "@/lib/judge/evidence";
import type { Receipt } from "@/lib/types";

interface Check {
  verified: boolean;
}

async function verify(proof: PrivateProof, claim: ReceiptClaim): Promise<Check> {
  const res = await fetch("/api/zk-verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contract_id: proof.contract_id, proof: proof.proof, claim }),
  });
  const body = (await res.json()) as Check & { error?: { message: string } };
  if (!res.ok) throw new Error(body.error?.message ?? "The check didn't run.");
  return body;
}

/** Whether this API can make private proofs (its /health says private_receipts). Asked once per page load. */
let proofsOn: Promise<boolean> | null = null;
function privateProofsAvailable(): Promise<boolean> {
  proofsOn ??= fetch(`${API_URL}/health`)
    .then(async (r) => ((await r.json()) as { private_receipts?: boolean }).private_receipts === true)
    .catch(() => false);
  return proofsOn;
}

/**
 * Private receipt: proves this paid payout's amount band, rate band, CBN date,
 * gap and fee without saying who was paid, which payout it was or which bank
 * account got the naira. The payroll contract checks the proof on testnet.
 */
export function PrivateProofCard({ payoutId, receipt }: { payoutId: string; receipt: Receipt }) {
  const { source, session } = useSession();
  const [ranges, setRanges] = useState<ProofRanges | null>(null);
  const [proof, setProof] = useState<PrivateProof | null>(null);
  const [checks, setChecks] = useState<{ real: boolean; tampered: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Sample mode always shows the card (with its button off); a live server only when it can make proofs.
  const [available, setAvailable] = useState<boolean | null>(session?.mode === "sample" ? true : null);
  useEffect(() => {
    if (session?.mode === "sample") return;
    let live = true;
    void privateProofsAvailable().then((on) => live && setAvailable(on));
    return () => {
      live = false;
    };
  }, [session?.mode]);

  async function prove() {
    if (!source) return;
    setBusy(true);
    setError(null);
    setChecks(null);
    try {
      const r = defaultRanges(receipt, newContext());
      setRanges(r);
      const p = await source.privateProof(payoutId, r);
      setProof(p);
      const [real, fake] = await Promise.all([verify(p, p.claim), verify(p, tampered(p.claim))]);
      setChecks({ real: real.verified, tampered: fake.verified });
    } catch (e) {
      const message = errorMessage(e);
      setError(
        /private-receipt tree|no on-chain id/i.test(message)
          ? "This receipt isn't in the private-receipt tree yet. The anchor adds paid receipts within a minute or two; try again shortly."
          : /not set up on this server/i.test(message)
            ? "Private receipts aren't switched on for this server yet."
            : message,
      );
    } finally {
      setBusy(false);
    }
  }

  if (available !== true) return null;

  return (
    <Card className="p-6">
      <p className="flex items-center gap-2 font-semibold">
        <EyeOff className="size-4" aria-hidden /> Private receipt
      </p>
      <p className="mt-1 text-sm text-muted">Prove what you were paid to a landlord or lender without showing your name, bank account or this payout.</p>

      {!proof && (
        <Button className="mt-4 w-full" variant="secondary" onClick={() => void prove()} busy={busy} disabled={session?.mode === "sample"}>
          <ShieldCheck className="size-4" aria-hidden /> {busy ? "Making the proof…" : "Make a private proof"}
        </Button>
      )}
      {session?.mode === "sample" && <p className="mt-2 text-xs text-muted">Sample mode has no real receipts. The live check is on the judge page.</p>}
      {error && (
        <div className="mt-3">
          <Notice tone="warn">{error}</Notice>
        </div>
      )}

      {proof && ranges && (
        <div className="mt-4 space-y-3 text-sm">
          <ul className="space-y-1.5 rounded-xl bg-canvas p-3">
            <li>
              Paid between <b>{ngn(ranges.amount_ngn_min)}</b> and <b>{ngn(ranges.amount_ngn_max)}</b>
            </li>
            <li>
              Rate between ₦{Number(ranges.rate_min).toLocaleString()} and ₦{Number(ranges.rate_max).toLocaleString()} per USD, CBN date {String(proof.claim.reference_date).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3")}
            </li>
            <li>
              Within {ranges.max_gap_bps} bps of the CBN rate, fee at most {Number(ranges.max_fee_usdc)} USDC
            </li>
          </ul>
          {checks && (
            <ul className="space-y-1.5">
              <li className="flex items-center gap-2">
                {checks.real ? <Check className="size-4 text-ok" aria-hidden /> : <X className="size-4 text-bad" aria-hidden />}
                Contract check: <b>{checks.real ? "verified" : "refused"}</b>
              </li>
              <li className="flex items-center gap-2">
                {!checks.tampered ? <Check className="size-4 text-ok" aria-hidden /> : <X className="size-4 text-bad" aria-hidden />}
                Same proof, naira floor raised by one kobo: <b>{checks.tampered ? "accepted (unexpected)" : "refused"}</b>
              </li>
            </ul>
          )}
          <p className="text-xs text-muted">
            Checked by <code className="font-mono">verify_receipt_proof</code> on the payroll contract on Stellar testnet. Anyone can run the same check with the proof below.
          </p>
          <div className="flex flex-wrap gap-2">
            <CopyButton value={JSON.stringify({ contract_id: proof.contract_id, call: proof.call, proof: proof.proof, claim: proof.claim }, null, 2)} label="Copy proof" />
            <Button size="sm" variant="secondary" onClick={() => void prove()} busy={busy}>
              New proof
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
