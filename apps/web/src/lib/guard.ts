/**
 * Wraps every async method of `target` so a rejection that `matches` (an
 * expired or revoked session) calls `onMatch` once per failure before it is
 * rethrown. The dashboard uses it to sign the person out on any 401.
 */
export function guardRejections<T extends object>(target: T, matches: (error: unknown) => boolean, onMatch: () => void): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value: unknown = Reflect.get(obj, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = (value as (...a: unknown[]) => unknown).apply(obj, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if (matches(error)) onMatch();
          throw error;
        });
      };
    },
  });
}
