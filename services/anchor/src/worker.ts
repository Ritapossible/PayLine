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
  /**
   * The last time any stage finished without an error: the worker is making
   * progress. A stage that keeps failing (say, Horizon unreachable) is not
   * progress, so a worker where every stage fails goes stale too.
   */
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
    if (outcome.ok) this.lastProgressAt = at;
  }

  /** How long since the leader last made progress (since it became leader, if it never has); null when not leading. */
  stalledForMs(): number | null {
    if (this.role !== "leader") return null;
    const since = this.lastProgressAt ?? this.leaderSince;
    return since ? this.#now().getTime() - since.getTime() : null;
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

export interface WatchdogOptions {
  readonly health: WorkerHealth;
  /** ANCHOR_WORKER_STALE_SECONDS, in milliseconds. */
  readonly staleAfterMs: number;
  readonly log: (message: string) => void;
  /** Ends the process; the host's restart policy (Railway: on failure) starts it again. */
  readonly exit: (code: number) => void;
  /** How often to look (default a tenth of staleAfterMs, at most 30 s). */
  readonly everyMs?: number;
}

/**
 * Exits the process when the leader has made no progress for `staleAfterMs`.
 * A health check does not restart a running service on Railway, and a stage
 * can hang on a call with no timeout, which no tick would ever notice: this
 * timer runs beside the ticks, so it fires even then. Returns a stop function.
 */
export function startWatchdog(o: WatchdogOptions): () => void {
  const every = o.everyMs ?? Math.min(30_000, Math.max(1_000, Math.floor(o.staleAfterMs / 10)));
  const timer = setInterval(() => {
    const stalled = o.health.stalledForMs();
    if (stalled === null || stalled <= o.staleAfterMs) return;
    clearInterval(timer);
    o.log(`worker made no progress for ${Math.round(stalled / 1000)}s (ANCHOR_WORKER_STALE_SECONDS is ${Math.round(o.staleAfterMs / 1000)}); exiting so the host restarts it`);
    o.exit(1);
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}
