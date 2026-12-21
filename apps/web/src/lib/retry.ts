/** How long to wait before the next automatic refresh after `failures` failed ones: 2s, 4s, 8s, 16s, then every 30s. */
export function refreshDelay(failures: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, failures));
}

/** The longest delay setTimeout accepts; anything longer fires at once. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Milliseconds until `at`, clamped to what setTimeout accepts. */
export function msUntil(at: number, now: number): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(0, at - now));
}
