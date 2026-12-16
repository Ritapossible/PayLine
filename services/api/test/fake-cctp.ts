import type { AttestationSource, AttestationState, PreparedReceive, ReceiveStatus, StellarReceiver } from "@payline/chains";
import { IrisUnavailable, ReceiveRefused, ReceiverUnavailable } from "@payline/chains";

/** Stands in for Circle's attestation API: each test sets what a burn transaction returns. */
export class FakeAttestations implements AttestationSource {
  readonly answers = new Map<string, AttestationState>();
  readonly asked: string[] = [];
  down = false;

  reset(): void {
    this.answers.clear();
    this.asked.length = 0;
    this.down = false;
  }

  messages(sourceDomain: number, transactionHash: string): Promise<AttestationState> {
    this.asked.push(`${sourceDomain}:${transactionHash}`);
    if (this.down) return Promise.reject(new IrisUnavailable("attestation service answered 503"));
    return Promise.resolve(this.answers.get(transactionHash) ?? { state: "not_found" });
  }
}

/** Stands in for Circle's CctpForwarder on Stellar testnet and the RPC that sends to it. */
export class FakeReceiver implements StellarReceiver {
  readonly prepared: { message: string; attestation: string; hash: string }[] = [];
  readonly sent: string[] = [];
  readonly statuses = new Map<string, ReceiveStatus>();
  refuse: string | null = null;
  down = false;
  validForMs = 120_000;
  now: () => Date = () => new Date();

  reset(): void {
    this.prepared.length = 0;
    this.sent.length = 0;
    this.statuses.clear();
    this.refuse = null;
    this.down = false;
  }

  prepare(message: string, attestation: string): Promise<PreparedReceive> {
    if (this.down) return Promise.reject(new ReceiverUnavailable("rpc down"));
    if (this.refuse) return Promise.reject(new ReceiveRefused(this.refuse));
    const hash = (this.prepared.length + 1).toString(16).padStart(64, "c");
    this.prepared.push({ message, attestation, hash });
    return Promise.resolve({ hash, envelope: `envelope-${hash}`, validUntil: new Date(this.now().getTime() + this.validForMs) });
  }

  send(envelope: string): Promise<void> {
    if (this.down) return Promise.reject(new ReceiverUnavailable("rpc down"));
    this.sent.push(envelope);
    return Promise.resolve();
  }

  status(hash: string): Promise<ReceiveStatus> {
    if (this.down) return Promise.reject(new ReceiverUnavailable("rpc down"));
    return Promise.resolve(this.statuses.get(hash) ?? { state: "not_found" });
  }
}
