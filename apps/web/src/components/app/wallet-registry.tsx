"use client";

import { useState } from "react";
import { Fingerprint } from "lucide-react";
import { SignerFeedback, useSignAndSubmit } from "./common";
import { Button, Notice } from "../ui";
import { useData, useSession } from "@/lib/session";
import { errorMessage } from "@/lib/source";

/**
 * A passkey wallet made when PayLine ran an earlier registry refuses calls on the current one
 * ("the treasury account has no rule for calls on C…"). One passkey approval adds the rule.
 */
export function WalletRegistryNotice() {
  const { session, source } = useSession();
  const passkey = session?.mode === "live" && !!session.account?.startsWith("C");
  const wallet = useData((s) => (passkey ? s.passkeyWallet() : Promise.resolve(null)), [passkey]);
  const signer = useSignAndSubmit();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  if (done) return <Notice tone="ok">Your wallet now approves payroll on the current PayLine contract. Try the step again.</Notice>;
  if (!wallet.data || wallet.data.registry_current !== false) return null;

  async function connect() {
    if (!source || busy) return;
    setError(null);
    setBusy(true);
    try {
      if (await signer.run(await source.connectWalletRegistry())) {
        setDone(true);
        wallet.reload();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-6 space-y-3">
      <Notice tone="warn">
        Your passkey wallet was made for an earlier PayLine contract, so it can't approve invites or payroll yet.
        Approve once with your passkey to connect it to the current one. Nothing else about the wallet changes.
      </Notice>
      <Button onClick={() => void connect()} busy={busy || signer.busy !== null}>
        <Fingerprint className="size-4" aria-hidden /> Connect wallet with passkey
      </Button>
      <SignerFeedback signer={signer} error={error} />
    </div>
  );
}
