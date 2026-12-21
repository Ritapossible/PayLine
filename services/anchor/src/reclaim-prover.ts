/**
 * The zkTLS prover: sends a Nomba transfer through Reclaim's attestor, which
 * sees the TLS session and signs what Nomba answered (docs/BANK_PROOF.md).
 *
 * Nomba has no idempotency, so the one zkFetch call IS the transfer. That is
 * why retries stay at 1 (zk-fetch counts attempts, not retries) and why only
 * errors raised before the attestor is contacted count as "never started".
 */
import { ProverNotStarted, type ReclaimProof, type TransferProver } from "@payline/bank-rail";

/** How long one proved transfer may take before its outcome is called unknown. Proofs take about 4 s. */
const PROVE_TIMEOUT_MS = 120_000;

interface ZkFetchModule {
  ReclaimClient: new (options: { orgToken: string; logs: boolean; retries: number }) => {
    zkFetch(url: string, options: unknown, secretOptions: unknown): Promise<unknown>;
  };
  BuilderAuthorizationError: new (...args: never[]) => Error;
  InvalidParamError: new (...args: never[]) => Error;
  NetworkError: new (...args: never[]) => Error;
}

export interface ReclaimProverOptions {
  readonly orgToken: string;
  readonly timeoutMs?: number;
  /** For tests: the zk-fetch module. */
  readonly load?: () => Promise<ZkFetchModule>;
}

export function reclaimProver(options: ReclaimProverOptions): TransferProver {
  const load = options.load ?? (() => import("@reclaimprotocol/zk-fetch") as unknown as Promise<ZkFetchModule>);
  let ready: Promise<{ mod: ZkFetchModule; client: InstanceType<ZkFetchModule["ReclaimClient"]> }> | undefined;

  return async (request) => {
    let mod: ZkFetchModule;
    let client: InstanceType<ZkFetchModule["ReclaimClient"]>;
    try {
      ready ??= load().then((m) => ({ mod: m, client: new m.ReclaimClient({ orgToken: options.orgToken, logs: false, retries: 1 }) }));
      ({ mod, client } = await ready);
    } catch (error) {
      ready = undefined;
      throw new ProverNotStarted(`zk-fetch did not load: ${message(error)}`);
    }

    // The TEE path needs a direct TLS connection to its enclave; the attestor path works behind proxies too.
    const call = client.zkFetch(
      request.url,
      { method: request.method, body: request.body, headers: { ...request.headers }, context: { ...request.context }, useTee: false },
      {
        // Secret headers reach the bank inside TLS but are redacted from the attestor and the claim.
        ...(request.secret.headers ? { headers: { ...request.secret.headers } } : {}),
        paramValues: { ...request.secret.paramValues },
        responseMatches: request.secret.responseMatches.map((m) => ({ ...m })),
      },
    );
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no proof after ${(options.timeoutMs ?? PROVE_TIMEOUT_MS) / 1000}s`)), options.timeoutMs ?? PROVE_TIMEOUT_MS);
    });
    try {
      return (await Promise.race([call, timeout])) as ReclaimProof;
    } catch (error) {
      // Raised while asking Reclaim for authorization (bad token, quota used up, Reclaim unreachable) or
      // while checking our arguments: the attestor was never contacted, so Nomba never saw the transfer.
      if (error instanceof mod.BuilderAuthorizationError || error instanceof mod.InvalidParamError || error instanceof mod.NetworkError) {
        throw new ProverNotStarted(`${error.name}: ${error.message}`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
