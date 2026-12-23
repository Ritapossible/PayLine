// Keeps the registry's storage alive (instance, code, payees, destinations,
// reserves, the private-receipt tree's live nodes and a bank-proof contract it
// calls). Entries renew themselves only when used, and the instance only on a
// few calls, so an idle week would archive the registry and stop everything.
// Once an hour this checks what is left and renews anything under about 3
// days back to 7, restoring anything already archived. The settler pays.
import { RENEW_BELOW_LEDGERS, registryStorageKeys, renewStorage, type RenewalReport } from "@payline/stellar";
import type { Keypair, rpc } from "@stellar/stellar-sdk";

const EVERY_MS = 60 * 60_000;

export interface StorageRenewalOptions {
  readonly server: rpc.Server;
  readonly signer: Keypair;
  readonly networkPassphrase: string;
  readonly contractId: string;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  readonly everyMs?: number;
}

export class StorageRenewal {
  #lastRunAt = 0;
  /** The last check's outcome, for /health. */
  last: (RenewalReport & { at: string }) | null = null;

  constructor(private readonly o: StorageRenewalOptions) {}

  async tick(): Promise<void> {
    const now = this.o.now?.() ?? Date.now();
    if (now - this.#lastRunAt < (this.o.everyMs ?? EVERY_MS)) return;
    const keys = await registryStorageKeys(this.o.server, this.o.contractId);
    const report = await renewStorage({
      server: this.o.server,
      signer: this.o.signer,
      networkPassphrase: this.o.networkPassphrase,
      keys,
      renewBelow: RENEW_BELOW_LEDGERS,
      ...(this.o.log ? { log: this.o.log } : {}),
    });
    this.#lastRunAt = now;
    this.last = { ...report, at: new Date(now).toISOString() };
  }
}
