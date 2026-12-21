/**
 * The zkTLS bank proof (docs/BANK_PROOF.md): the anchor sends each Nomba
 * transfer through a Reclaim attestor, which signs what Nomba answered. The
 * `payline_bank_proof` contract then checks that claim against the receipt.
 *
 * Everything public in the request ends up in the signed claim, and so on
 * chain. The account number, account name and bank code are secret
 * parameters: the attestor checks they were sent, but they are never in the
 * claim. The contract writes the same strings in Rust
 * (`payline_bank_proof/src/claim.rs`); both are pinned to a real proof.
 */
import { BankRailError } from "./errors.js";
import { koboToNairaNumber, mapStatus, NOMBA_SANDBOX_URL } from "./nomba.js";
import type { Bank, BankRail, ReceiptRef, ReclaimProof, ResolvedAccount, TransferRequest, TransferResult } from "./types.js";

export const NOMBA_TRANSFER_ENDPOINT = `${NOMBA_SANDBOX_URL}/v2/transfers/bank`;

/** Fixed so the whole request body is known to the contract. */
export const PROVED_SENDER_NAME = "Payline";
export const PROVED_NARRATION = "Payline payout";

/**
 * Nomba's code and description, then the accepted transfer's id, status and
 * amount. The last part is optional in the pattern so it never fails to
 * match, but the attestor only signs a 2xx answer, and every accepted Nomba
 * transfer carries it. No backslashes, so it reads the same inside JSON.
 */
export const NOMBA_RESPONSE_REGEX =
  '"code":"(?<code>[0-9]{2,3})","description":"(?<description>[A-Z_]{1,40})"' +
  '(?:,"status":true,"data":[{]"id":"(?<transfer_id>API-TRANSFER-[0-9A-Za-z-]{1,80})","status":"(?<status>[A-Z_]{1,32})","type":"transfer","amount":(?<amount>[0-9]{1,12}(?:[.][0-9]{1,2})?),)?';

export const CONTEXT_ADDRESS = "0x0000000000000000000000000000000000000000";

/** The transfer reference sent to the bank for a receipt; the contract derives the same. */
export function provedReference(source: ReceiptRef): string {
  return source.kind === "payout" ? `pl-po-${source.payoutId}` : `pl-pr-${source.runId}-${source.payeeId}`;
}

/** The claim's context message: ties it to the reference. */
export const contextMessage = (reference: string) => `payline:${reference}`;

export interface ProvedTransferRequest {
  readonly url: string;
  readonly method: "POST";
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly context: { readonly contextAddress: string; readonly contextMessage: string };
  readonly secret: {
    /**
     * Sent to the bank but hidden from the attestor and left out of the claim:
     * the Nomba access token and account id, when the rail has credentials, so
     * the transfer lands in the same account its status is later read from.
     */
    readonly headers?: Readonly<Record<string, string>>;
    readonly paramValues: { readonly accountNumber: string; readonly accountName: string; readonly bankCode: string };
    readonly responseMatches: readonly { readonly type: "regex"; readonly value: string }[];
  };
}

/** The zkFetch request for one Nomba transfer. Key order matters: it is the body the contract rebuilds. */
export function provedTransferRequest(input: {
  readonly source: ReceiptRef;
  readonly amountKobo: bigint;
  readonly accountNumber: string;
  readonly accountName: string;
  readonly bankCode: string;
  readonly endpoint?: string;
  readonly secretHeaders?: Readonly<Record<string, string>>;
}): ProvedTransferRequest {
  const reference = provedReference(input.source);
  return {
    url: input.endpoint ?? NOMBA_TRANSFER_ENDPOINT,
    method: "POST",
    body: JSON.stringify({
      amount: koboToNairaNumber(input.amountKobo),
      accountNumber: "{{accountNumber}}",
      accountName: "{{accountName}}",
      bankCode: "{{bankCode}}",
      merchantTxRef: reference,
      senderName: PROVED_SENDER_NAME,
      narration: PROVED_NARRATION,
    }),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    context: { contextAddress: CONTEXT_ADDRESS, contextMessage: contextMessage(reference) },
    secret: {
      ...(input.secretHeaders && Object.keys(input.secretHeaders).length ? { headers: { ...input.secretHeaders } } : {}),
      paramValues: { accountNumber: input.accountNumber, accountName: input.accountName, bankCode: input.bankCode },
      responseMatches: [{ type: "regex", value: NOMBA_RESPONSE_REGEX }],
    },
  };
}

/** The contract's TransferClaim, in plain values. */
export interface TransferClaim {
  readonly code: string;
  readonly description: string;
  readonly accepted: { readonly amount: string; readonly status: string; readonly transferId: string };
  readonly providerHash: string;
  readonly owner: string;
  readonly timestampS: number;
  readonly epoch: number;
  readonly signature: string;
}

export class BankProofFormatError extends Error {
  override readonly name = "BankProofFormatError";
}

const hex = (value: string, bytes: number, what: string): string => {
  const v = value.toLowerCase();
  if (!new RegExp(`^0x[0-9a-f]{${bytes * 2}}$`).test(v)) throw new BankProofFormatError(`${what} is not ${bytes} bytes of hex`);
  return v;
};

/** Parses Nomba's naira amount ("1500", "1500.5") into kobo. */
export function nairaTextToKobo(text: string): bigint {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,2}))?$/.exec(text);
  if (!m) throw new BankProofFormatError(`amount ${JSON.stringify(text)} is not naira`);
  return BigInt(m[1] ?? "0") * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
}

/** Reads the claim fields out of a proof and checks it describes this transfer. */
export function transferClaimFromProof(proof: ReclaimProof, expected: { readonly reference: string; readonly amountKobo: bigint; readonly endpoint?: string }): TransferClaim {
  const c = proof.claimData;
  if (c.provider !== "http") throw new BankProofFormatError(`provider is ${c.provider}, not http`);
  const params = JSON.parse(c.parameters) as { url?: string; body?: string };
  if (params.url !== (expected.endpoint ?? NOMBA_TRANSFER_ENDPOINT)) throw new BankProofFormatError("the proof is for another endpoint");
  const body = JSON.parse(params.body ?? "{}") as { merchantTxRef?: string; amount?: number };
  if (body.merchantTxRef !== expected.reference) throw new BankProofFormatError("the proof is for another reference");
  if (body.amount !== koboToNairaNumber(expected.amountKobo)) throw new BankProofFormatError("the proof is for another amount");

  const context = JSON.parse(c.context) as { contextMessage?: string; providerHash?: string; extractedParameters?: Record<string, string> };
  if (context.contextMessage !== contextMessage(expected.reference)) throw new BankProofFormatError("the proof carries another context");
  const x = context.extractedParameters ?? {};
  const { code, description, amount, status, transfer_id: transferId } = x;
  if (code === undefined || description === undefined) throw new BankProofFormatError("the bank's code and description were not extracted");
  if (amount === undefined || status === undefined || transferId === undefined) throw new BankProofFormatError("the bank did not accept the transfer");
  if (nairaTextToKobo(amount) !== expected.amountKobo) throw new BankProofFormatError(`the bank accepted ${amount} naira, not the receipt's amount`);

  const signature = proof.signatures[0];
  if (signature === undefined) throw new BankProofFormatError("the proof has no signature");
  return {
    code,
    description,
    accepted: { amount, status, transferId },
    providerHash: hex(context.providerHash ?? "", 32, "providerHash"),
    owner: hex(c.owner, 20, "owner"),
    timestampS: c.timestampS,
    epoch: c.epoch,
    signature: hex(signature, 65, "signature"),
  };
}

/** Makes one zkTLS request and returns its proof. The anchor backs it with @reclaimprotocol/zk-fetch. */
export type TransferProver = (request: ProvedTransferRequest, signal?: AbortSignal) => Promise<ReclaimProof>;

/** Thrown by a prover when nothing was sent (for example, no quota left): the plain rail may send instead. */
export class ProverNotStarted extends Error {
  override readonly name = "ProverNotStarted";
}

/**
 * A bank rail that sends each transfer with a `proofSource` through a zkTLS
 * attestor, so the result carries a proof of the bank's answer. Everything
 * else goes to the plain rail.
 *
 * Sending a transfer through the attestor is the transfer: there is no
 * second request. So a failure after the prover started is treated like a
 * lost answer (`outcome_unknown`, never resent), except a 4xx from the bank,
 * which the attestor reports without signing: the bank refused, no naira
 * moved. Only a prover that never started falls back to the plain rail.
 */
/** A rail whose requests carry credentials; a proved transfer must carry the same ones. */
export interface CredentialedRail {
  /** The headers that authenticate a request to the provider, or none without credentials. */
  authHeaders(signal?: AbortSignal): Promise<Readonly<Record<string, string>>>;
}

export class ProvingRail implements BankRail {
  readonly provider: string;
  readonly canQueryStatus: boolean;

  constructor(
    private readonly inner: BankRail & Partial<CredentialedRail>,
    private readonly prove: TransferProver,
    private readonly log?: (message: string) => void,
  ) {
    this.provider = inner.provider;
    this.canQueryStatus = inner.canQueryStatus;
  }

  listBanks(signal?: AbortSignal): Promise<readonly Bank[]> {
    return this.inner.listBanks(signal);
  }

  resolveAccount(bankCode: string, accountNumber: string, signal?: AbortSignal): Promise<ResolvedAccount> {
    return this.inner.resolveAccount(bankCode, accountNumber, signal);
  }

  getTransfer(reference: string, signal?: AbortSignal): Promise<TransferResult> {
    return this.inner.getTransfer(reference, signal);
  }

  async sendTransfer(request: TransferRequest, signal?: AbortSignal): Promise<TransferResult> {
    const source = request.proofSource;
    if (source === undefined) return this.inner.sendTransfer(request, signal);
    if (request.reference !== provedReference(source)) {
      throw new BankRailError("invalid_request", `transfer ${request.reference}: a proved transfer must use the reference ${provedReference(source)}`);
    }
    // With credentials, the transfer goes to the same Nomba account getTransfer later reads from;
    // without them, a status check would look in the wrong account and never find it.
    let secretHeaders: Readonly<Record<string, string>>;
    try {
      secretHeaders = (await this.inner.authHeaders?.(signal)) ?? {};
    } catch (error) {
      // Nothing was sent yet: refusing here is safe to retry or refund like any refusal before sending.
      if (error instanceof BankRailError) throw error;
      throw new BankRailError("provider_unavailable", `transfer ${request.reference}: could not get the provider's credentials`, { provider: this.provider, cause: error });
    }
    const proved = provedTransferRequest({
      source,
      amountKobo: request.amountKobo,
      accountNumber: request.accountNumber,
      accountName: request.accountName,
      bankCode: request.bankCode,
      secretHeaders,
    });

    let proof: ReclaimProof;
    try {
      proof = await this.prove(proved, signal);
    } catch (error) {
      if (error instanceof ProverNotStarted) {
        this.log?.(`${request.reference}: zkTLS prover did not start (${error.message}); sending without a bank proof`);
        return this.inner.sendTransfer(request, signal);
      }
      const message = error instanceof Error ? error.message : String(error);
      const status = /Provider returned error (\d{3})/.exec(message)?.[1];
      if (status !== undefined && status.startsWith("4")) {
        throw new BankRailError("rejected", `transfer ${request.reference}: the bank refused it (HTTP ${status}); refusals are not signed, so no proof`, {
          provider: this.provider,
          httpStatus: Number(status),
          cause: error,
        });
      }
      throw new BankRailError("outcome_unknown", `transfer ${request.reference}: the zkTLS request failed (${message}); check status before any retry`, {
        provider: this.provider,
        cause: error,
      });
    }

    // The proof is what the bank answered; read the result from it, and check it is this transfer.
    let claim: TransferClaim;
    try {
      claim = transferClaimFromProof(proof, { reference: request.reference, amountKobo: request.amountKobo });
    } catch (error) {
      throw new BankRailError("outcome_unknown", `transfer ${request.reference}: the bank's answer could not be read from the proof (${(error as Error).message}); check status before any retry`, {
        provider: this.provider,
        cause: error,
      });
    }
    return {
      provider: this.provider,
      reference: request.reference,
      providerId: claim.accepted.transferId,
      state: mapStatus(claim.accepted.status),
      providerStatus: claim.accepted.status,
      amountKobo: request.amountKobo,
      proof,
    };
  }
}
