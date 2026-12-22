/** Privy app IDs are 25 letters and digits; Privy refuses to start with anything else. */
export function validPrivyAppId(value: string | undefined): string {
  const id = (value ?? "").trim();
  return /^[a-z0-9]{25}$/i.test(id) ? id : "";
}

export const SLOW = "Email and Google sign-in didn't load. A VPN or content blocker can stop it: try without one, or use Albedo or Freighter.";

/**
 * Joins the queue of callers waiting for Privy to load. Gives up after timeoutMs with a message the
 * person can act on (a VPN or blocker can stop Privy loading), rather than leaving a button spinning.
 */
export function waitWithTimeout<T>(queue: { resolve(value: T): void; reject(error: Error): void }[], timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const waiter = {
      resolve: (value: T) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error: Error) => {
        clearTimeout(timer);
        reject(error);
      },
    };
    const timer = setTimeout(() => {
      const at = queue.indexOf(waiter);
      if (at >= 0) queue.splice(at, 1);
      reject(new Error(SLOW));
    }, timeoutMs);
    queue.push(waiter);
  });
}
