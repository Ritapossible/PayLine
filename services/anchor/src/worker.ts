/**
 * The worker's tick: each stage (deposits, rate feed, open withdrawals,
 * settler, payroll, bank proofs, retention) runs on its own, so one that
 * throws or stalls on a bad item never stops the others. WorkerHealth keeps
 * what /health reports: when each stage last finished and how.
 */

export interface Stage {
  readonly name: string;
  readonly run: () => Promise<unknown>;
}

export interface StageHealth {
  readonly lastOkAt: Date | null;
  readonly lastErrorAt: Date | null;
  readonly lastError: string | null;
  readonly lastMs: number | null;
  readonly consecutiveErrors: number;
}

export type WorkerRole = "starting" | "standby" | "leader" | "stopping";

export class WorkerHealth {
  role: WorkerRole = "starting";
  /** When this process became the worker. */
  leaderSince: Date | null = null;
  /** When the last tick started and finished (finished: every stage ran, whatever its outcome). */
  lastTickStartedAt: Date | null = null;
  lastTickAt: Date | null = null;
  /** The last time any stage finished: the worker is making progress. */
  lastProgressAt: Date | null = null;
  readonly #stages = new Map<string, StageHealth>();
  readonly #now: () => Date;

  constructor(now: () => Date = () => new Date()) {
    this.#now = now;
  }

  now(): Date {
    return this.#now();
  }

  record(name: string, outcome: { ok: true; ms: number } | { ok: false; ms: number; error: string }): void {
    const at = this.#now();
    const before = this.#stages.get(name);
    this.#stages.set(
      name,
      outcome.ok
        ? { lastOkAt: at, lastErrorAt: before?.lastErrorAt ?? null, lastError: before?.lastError ?? null, lastMs: outcome.ms, consecutiveErrors: 0 }
        : { lastOkAt: before?.lastOkAt ?? null, lastErrorAt: at, lastError: outcome.error, lastMs: outcome.ms, consecutiveErrors: (before?.consecutiveErrors ?? 0) + 1 },
    );
    this.lastProgressAt = at;
  }

  stages(): Record<string, StageHealth> {
    return Object.fromEntries(this.#stages);
  }
}

/** A stage that has not finished for this long is reported; it keeps running (no item is abandoned midway). */
const SLOW_STAGE_MS = 60_000;

/**
 * Runs every stage once, each in its own try/catch, while `stillLeader` says
 * so. Returns the names of the stages that failed. Never throws.
 */
export async function runTick(
  stages: readonly Stage[],
  health: WorkerHealth,
  log: (message: string) => void,
  stillLeader: () => boolean = () => true,
): Promise<string[]> {
  health.lastTickStartedAt = health.now();
  const failed: string[] = [];
  for (const stage of stages) {
    // A lost lock connection is noticed between stages, not only at the next tick.
    if (!stillLeader()) break;
    const started = Date.now();
    try {
      await stage.run();
      const ms = Date.now() - started;
      health.record(stage.name, { ok: true, ms });
      if (ms > SLOW_STAGE_MS) log(`stage ${stage.name} took ${Math.round(ms / 1000)}s`);
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      health.record(stage.name, { ok: false, ms: Date.now() - started, error: message.slice(0, 500) });
      failed.push(stage.name);
      log(`stage ${stage.name} failed: ${message}`);
    }
  }
  health.lastTickAt = health.now();
  return failed;
}

/**
 * Runs named parts of one stage, each in its own try/catch, so a failure in
 * one (say, the stray-refund queue) does not skip the rest. Throws one error
 * naming every part that failed, after all have run.
 */
export async function runParts(stage: string, parts: readonly (readonly [string, () => Promise<unknown>])[], log?: (message: string) => void): Promise<void> {
  const failed: string[] = [];
  for (const [name, run] of parts) {
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${name}: ${message}`);
      log?.(`${stage} ${name} failed: ${message}`);
    }
  }
  if (failed.length) throw new Error(`${stage}: ${failed.join("; ")}`);
}
