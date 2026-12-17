/**
 * Turns a live payout into the four steps the demo shows. Pure, so the screen
 * and the tests agree on what each status means.
 */
import type { Payout } from "@/lib/types";

export type StepState = "done" | "active" | "waiting" | "failed";

export interface LiveStep {
  readonly key: "quote" | "paid" | "receipt" | "bank";
  readonly title: string;
  readonly state: StepState;
  readonly detail: string;
  /** A Stellar transaction to link to on stellar.expert, when there is one. */
  readonly tx?: string;
  readonly href?: string;
}

const PROBLEM = new Set(["expired", "refunding", "refunded", "needs_support"]);
const ORDER = ["awaiting_funds", "funded", "settled", "paying_bank", "paid"] as const;

function reached(status: string, at: (typeof ORDER)[number]): boolean {
  const i = ORDER.indexOf(status as (typeof ORDER)[number]);
  return i >= 0 && i >= ORDER.indexOf(at);
}

export function isFinished(payout: Pick<Payout, "status" | "bank_transfer_id">): boolean {
  return payout.status === "paid" || PROBLEM.has(payout.status) || (payout.status === "paying_bank" && payout.bank_transfer_id !== null);
}

export function problemText(payout: Pick<Payout, "status" | "failure">): string | null {
  switch (payout.status) {
    case "expired":
      return "The quote ran out before the payment arrived. Nothing was paid out.";
    case "refunding":
      return "The bank payout failed, so the USDC is being sent back to the demo wallet.";
    case "refunded":
      return "The bank payout failed and the USDC went back to the demo wallet.";
    case "needs_support":
      return `This payout stopped and needs a person to look at it${payout.failure ? `: ${payout.failure}` : "."}`;
    default:
      return null;
  }
}

export function liveSteps(payout: Payout): LiveStep[] {
  const problem = PROBLEM.has(payout.status);
  const paidTx = payout.x402?.transaction ?? payout.stellar_tx ?? undefined;
  const paid = paidTx !== undefined || reached(payout.status, "funded");
  const receipt = payout.receipt;
  const bankSent = payout.status === "paid" || payout.bank_transfer_id !== null;

  const paidState: StepState = paid ? "done" : problem ? "failed" : "active";
  const receiptState: StepState = receipt ? "done" : !paid ? "waiting" : problem ? "failed" : "active";
  const bankState: StepState = bankSent ? "done" : !receipt ? (problem && paid ? "failed" : "waiting") : problem ? "failed" : "active";

  return [
    {
      key: "quote",
      title: "Quote fixed",
      state: "done",
      detail: `₦${payout.amount_ngn} for ${payout.total_usdc} USDC, fee shown on its own line`,
    },
    {
      key: "paid",
      title: "USDC paid over x402",
      state: paidState,
      detail: paid ? "Signed by the demo wallet and settled on Stellar testnet" : "Waiting for the x402 payment to settle",
      ...(paidTx ? { tx: paidTx } : {}),
    },
    {
      key: "receipt",
      title: "Receipt written on-chain",
      state: receiptState,
      detail: receipt ? "Written by the PayLine registry contract" : "Written once the deposit is confirmed",
      ...(receipt ? { tx: receipt.tx, href: receipt.url } : {}),
    },
    {
      key: "bank",
      title: "Naira sent to the bank",
      state: bankState,
      detail: payout.status === "paid" ? "The sandbox bank reports the transfer paid" : bankSent ? "Transfer sent to the sandbox bank" : "Sent after the receipt",
    },
  ];
}
