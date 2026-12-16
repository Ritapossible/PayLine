import { IRIS_SANDBOX_URL } from "./constants.js";

/**
 * Circle's attestation service, GET /v2/messages/{sourceDomainId}?transactionHash=
 * (https://developers.circle.com/api-reference/cctp/all/get-messages-v2).
 * `status` is `complete` once the attestation is signed, `pending_confirmations`
 * before; `message` is "0x" and `attestation` "PENDING" until then.
 */
export interface IrisMessage {
  readonly status: string;
  readonly message: string;
  readonly attestation: string | null;
  readonly eventNonce?: string;
}

export type AttestationState =
  | { readonly state: "not_found" }
  | { readonly state: "pending"; readonly detail: string }
  | { readonly state: "complete"; readonly message: `0x${string}`; readonly attestation: `0x${string}` }
  | { readonly state: "ambiguous"; readonly count: number };

export class IrisUnavailable extends Error {
  override readonly name = "IrisUnavailable";
}

const HEX = /^0x[0-9a-fA-F]+$/;

/** Maps Iris's answer for one source transaction to what PayLine does next. */
export function attestationState(messages: readonly IrisMessage[] | undefined): AttestationState {
  if (!messages || messages.length === 0) return { state: "not_found" };
  // One burn per intent: a transaction with several CCTP messages is refused rather than guessed at.
  if (messages.length > 1) return { state: "ambiguous", count: messages.length };
  const [m] = messages as [IrisMessage];
  if (m.status === "complete" && HEX.test(m.message) && m.message !== "0x" && m.attestation && HEX.test(m.attestation)) {
    return { state: "complete", message: m.message as `0x${string}`, attestation: m.attestation as `0x${string}` };
  }
  return { state: "pending", detail: m.status };
}

export interface AttestationSource {
  messages(sourceDomain: number, transactionHash: string): Promise<AttestationState>;
}

export class IrisClient implements AttestationSource {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(options: { baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.#baseUrl = (options.baseUrl ?? IRIS_SANDBOX_URL).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  async messages(sourceDomain: number, transactionHash: string): Promise<AttestationState> {
    const url = `${this.#baseUrl}/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(transactionHash)}`;
    let res: Response;
    try {
      res = await this.#fetch(url, { signal: AbortSignal.timeout(10_000) });
    } catch (error) {
      throw new IrisUnavailable(`attestation service unreachable: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 404 means Circle has not indexed the burn yet.
    if (res.status === 404) return { state: "not_found" };
    if (!res.ok) throw new IrisUnavailable(`attestation service answered ${res.status}`);
    const body = (await res.json()) as { messages?: IrisMessage[] };
    return attestationState(body.messages);
  }
}
