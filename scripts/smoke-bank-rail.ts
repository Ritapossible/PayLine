/**
 * Live check of the bank rail against Nomba's sandbox (no real money moves):
 *   1. the bank list loads and contains GTBank (058),
 *   2. an account name resolves,
 *   3. a transfer is accepted and Nomba returns its own transaction id,
 *   4. the documented sandbox failure (account 0000000451) is refused as
 *      insufficient balance, and Payline maps it to the right error.
 *
 * Final status (paid / refunded) needs Nomba sandbox credentials; without
 * them the transfer is recorded as pending, never marked paid by us.
 * Results are saved under "bankRail" in deploy/testnet.json.
 */
import { randomBytes } from "node:crypto";
import { BankRailError, NombaRail, type TransferRequest } from "@payline/bank-rail";
import { maskAccount } from "@payline/shared";
import { mergeDeploy } from "./lib/deploy-file.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`bank smoke failed: ${message}`);
}

const rail = new NombaRail();
const runId = `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

const banks = await rail.listBanks();
const gtbank = banks.find((bank) => bank.code === "058");
assert(gtbank, "GTBank (058) missing from the bank list");
console.log(`banks: ${banks.length} (e.g. ${gtbank.name} ${gtbank.code})`);

const account = await rail.resolveAccount("058", "0554772814");
console.log(`resolved ${maskAccount(account.accountNumber)} at ${gtbank.name}: ${account.accountName}`);

const base: Omit<TransferRequest, "reference" | "accountNumber"> = {
  amountKobo: 150_000n, // ₦1,500.00
  bankCode: "058",
  accountName: account.accountName,
  narration: "Payline sandbox payout",
  senderName: "Payline",
};

const sent = await rail.sendTransfer({ ...base, reference: `pl_smoke_ok_${runId}`, accountNumber: account.accountNumber });
assert(sent.providerId, "Nomba returned no transaction id");
assert(sent.state !== "failed", `transfer failed: ${sent.providerStatus}`);
console.log(`transfer ${sent.reference}: ${sent.providerStatus} (${sent.state}), Nomba id ${sent.providerId}`);

let refusal: BankRailError | undefined;
try {
  await rail.sendTransfer({ ...base, reference: `pl_smoke_nsf_${runId}`, accountNumber: "0000000451" });
} catch (error) {
  if (!(error instanceof BankRailError)) throw error;
  refusal = error;
}
assert(refusal?.code === "insufficient_balance", `expected insufficient_balance, got ${refusal?.code ?? "success"}`);
console.log(`refusal check: ${refusal.message}`);

mergeDeploy({
  bankRail: {
    provider: rail.provider,
    environment: "sandbox.nomba.com (no real money)",
    credentials: rail.canQueryStatus ? "sandbox account" : "none (public sandbox)",
    checkedAt: new Date().toISOString(),
    banks: banks.length,
    transfer: {
      reference: sent.reference,
      nombaId: sent.providerId,
      providerStatus: sent.providerStatus,
      state: sent.state,
      amountNgn: "1500.00",
    },
    refusal: { reference: `pl_smoke_nsf_${runId}`, code: refusal.code, providerCode: refusal.details.providerCode ?? null },
  },
});
console.log("saved to deploy/testnet.json (bankRail)");
