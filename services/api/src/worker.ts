// The API's background work: payout sync, payroll sync, CCTP funding sync and
// webhook delivery. Only the leader runs it (a Postgres advisory lock held on a
// connection of its own, see Leadership in @payline/db). Each kind of work is
// its own loop with its own error handling and sleep, so a slow webhook
// receiver or a slow Circle API cannot hold up payouts or payroll.
import { setTimeout as sleep } from "node:timers/promises";

export interface LoopState {
  readonly lastStartedAt: Date | null;
  readonly lastOkAt: Date | null;
  readonly lastErrorAt: Date | null;
  readonly lastError: string | null;
  readonly passes: number;
}

export interface WorkerSnapshot {
  /** True while this process holds the worker lock. */
  readonly leader: boolean;
  readonly leaderSince: Date | null;
  readonly loops: Readonly<Record<string, LoopState>>;
}

/** What /health reports about the worker: shared between the loops and the HTTP side. */
export class WorkerStatus {
  #leaderSince: Date | null = null;
  readonly #loops = new Map<string, LoopState>();

  get leader(): boolean {
    return this.#leaderSince !== null;
  }

  setLeader(leader: boolean, at = new Date()): void {
    this.#leaderSince = leader ? (this.#leaderSince ?? at) : null;
  }

  record(name: string, patch: Partial<LoopState>): void {
    const before = this.#loops.get(name) ?? { lastStartedAt: null, lastOkAt: null, lastErrorAt: null, lastError: null, passes: 0 };
    this.#loops.set(name, { ...before, ...patch });
  }

  snapshot(): WorkerSnapshot {
    return { leader: this.leader, leaderSince: this.#leaderSince, loops: Object.fromEntries(this.#loops) };
  }
}

export interface LoopOptions {
  readonly intervalMs: number;
  readonly signal: AbortSignal;
  readonly status: WorkerStatus;
  readonly log: (message: string) => void;
  readonly now?: () => Date;
  /**
   * Asked before every pass: false means this process no longer holds the
   * worker lock (another copy may already run the worker), so the loop stops
   * without starting the pass. The caller stops the others and exits.
   */
  readonly stillLeader?: () => Promise<boolean>;
}

/**
 * Runs `work` until the signal aborts: one pass, then a sleep. A failed pass is
 * logged and recorded, and the loop carries on. Resolves when stopped.
 */
export async function runLoop(name: string, work: () => Promise<unknown>, o: LoopOptions): Promise<void> {
  const now = o.now ?? (() => new Date());
  while (!o.signal.aborted) {
    if (o.stillLeader && !(await o.stillLeader())) return;
    if (o.signal.aborted) return;
    const started = now();
    o.status.record(name, { lastStartedAt: started });
    try {
      await work();
      const state = o.status.snapshot().loops[name];
      o.status.record(name, { lastOkAt: now(), passes: (state?.passes ?? 0) + 1 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const state = o.status.snapshot().loops[name];
      o.status.record(name, { lastErrorAt: now(), lastError: message.slice(0, 300), passes: (state?.passes ?? 0) + 1 });
      o.log(`${name} failed: ${message}`);
    }
    await sleep(o.intervalMs, undefined, { signal: o.signal }).catch(() => undefined);
  }
}

/** Runs every loop at once and resolves when all have stopped. */
export function runLoops(loops: Readonly<Record<string, () => Promise<unknown>>>, o: LoopOptions): Promise<void> {
  return Promise.all(Object.entries(loops).map(([name, work]) => runLoop(name, work, o))).then(() => undefined);
}

export interface LoopWatchdogOptions {
  readonly status: WorkerStatus;
  /** API_WORKER_STALE_SECONDS, in milliseconds. */
  readonly staleAfterMs: number;
  readonly log: (message: string) => void;
  /** Ends the process; the host's restart policy (Railway: on failure) starts it again. */
  readonly exit: (code: number) => void;
  readonly now?: () => Date;
  /** How often to look (default a tenth of staleAfterMs, at most 30 s). */
  readonly everyMs?: number;
}

/**
 * Exits the process when one of the leader's loops has been in the same pass
 * for longer than `staleAfterMs`: a call with no timeout has hung it, and a
 * running service is not restarted for a failing health check. A loop whose
 * passes fail is not stuck (it sleeps and tries again), so it is left alone.
 * Returns a stop function.
 */
export function startLoopWatchdog(o: LoopWatchdogOptions): () => void {
  const now = o.now ?? (() => new Date());
  const every = o.everyMs ?? Math.min(30_000, Math.max(1_000, Math.floor(o.staleAfterMs / 10)));
  const timer = setInterval(() => {
    const snapshot = o.status.snapshot();
    if (!snapshot.leader) return;
    for (const [name, loop] of Object.entries(snapshot.loops)) {
      const started = loop.lastStartedAt?.getTime();
      if (started === undefined) continue;
      const ended = Math.max(loop.lastOkAt?.getTime() ?? 0, loop.lastErrorAt?.getTime() ?? 0);
      const runningMs = now().getTime() - started;
      if (ended >= started || runningMs <= o.staleAfterMs) continue;
      clearInterval(timer);
      o.log(`worker loop ${name} has been in one pass for ${Math.round(runningMs / 1000)}s (API_WORKER_STALE_SECONDS is ${Math.round(o.staleAfterMs / 1000)}); exiting so the host restarts it`);
      o.exit(1);
      return;
    }
  }, every);
  timer.unref();
  return () => clearInterval(timer);
}
