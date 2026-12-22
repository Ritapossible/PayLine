import type { PreparedTransaction } from "./types";

/**
 * What a submitted transaction means for the person who signed it. The API
 * answers `POST /v1/transactions/:id/submit` with 200 whatever the chain
 * decided, so the status field, not the HTTP status, says whether it worked.
 */
export type TxOutcome = "succeeded" | "failed" | "waiting";

export function txOutcome(tx: Pick<PreparedTransaction, "status">): TxOutcome {
  switch (tx.status) {
    case "succeeded":
      return "succeeded";
    case "submitting":
    case "pending":
      return "waiting";
    // "prepared" after a submit means nothing reached the network (the API put it back); "expired" can't be sent any more.
    default:
      return "failed";
  }
}

const KNOWN: Record<string, string> = {
  rejected:
    "Stellar refused the transaction. The contract only accepts a change signed by the account it belongs to, so check that you signed with the right wallet.",
  destination_changed: "A payee changed where their pay goes after this was prepared, so the contract refused it. Prepare it again to use their new choice.",
  payee_not_ready: "A payee in this transaction hasn't accepted their invite, or was removed, so the contract refused it.",
  already_paid: "The contract has already recorded this run, so it refused to pay it twice.",
  treasury_short: "The treasury doesn't hold enough USDC for this. Add USDC, then prepare it again.",
  network_fee_too_high:
    "Nothing was sent: Stellar testnet's storage fees are unusually high right now, above what PayLine pays for one passkey approval. Your wallet and its settings are unchanged. Try again later.",
  over_wallet_limit: "This would go over your passkey wallet's daily limit, so the wallet refused it.",
  rate_check_failed: "The contract couldn't check the naira rate against its oracle just now, so it refused the transaction. Try again in a few minutes.",
};

/** A failed or expired transaction in plain words, with the API's code for support. */
export function txFailureMessage(tx: Pick<PreparedTransaction, "status" | "error" | "error_code">): string {
  if (tx.status === "expired") return "This transaction's time window passed before it was sent. Prepare it again.";
  if (tx.status === "prepared") return "The transaction wasn't sent. Try again.";
  const code = tx.error_code ?? "";
  const known = KNOWN[code];
  if (known) return known;
  if (code.startsWith("contract_error_")) return `The contract refused the transaction (error ${code.slice("contract_error_".length)}).${tx.error ? ` ${tx.error}` : ""}`;
  return tx.error ? `The transaction failed: ${tx.error}` : "The transaction failed on Stellar.";
}

/** 1s, 2s, 4s, then every 8s. */
export function pollDelay(attempt: number): number {
  return Math.min(8_000, 1_000 * 2 ** Math.max(0, attempt));
}

export class StillWaitingError extends Error {
  override readonly name = "StillWaitingError";
  constructor(readonly tx: PreparedTransaction) {
    super("Stellar hasn't confirmed this yet. It may still land: reload this page in a minute to see where it stands.");
  }
}

/**
 * Reads a waiting transaction until it is final. Read failures are retried
 * like a still-pending answer, since the transaction may land meanwhile.
 * Gives up after `maxMs` with a StillWaitingError carrying the last answer.
 */
export async function waitForTransaction(
  read: (id: string) => Promise<PreparedTransaction>,
  tx: PreparedTransaction,
  options: { maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<PreparedTransaction> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + (options.maxMs ?? 120_000);
  let last = tx;
  for (let attempt = 0; txOutcome(last) === "waiting"; attempt++) {
    if (now() >= deadline) throw new StillWaitingError(last);
    await sleep(pollDelay(attempt));
    try {
      last = await read(tx.id);
    } catch {
      // A missed read: keep waiting.
    }
  }
  return last;
}
