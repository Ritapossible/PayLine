import { describe, expect, it } from "vitest";
import { RELOAD_TO_TOP_SCRIPT } from "./reload-to-top";

type Fake = ReturnType<typeof fakePage>;

function fakePage(type: string, hash = "") {
  const calls: { scrollTo: unknown[][]; replaceState: unknown[][] } = { scrollTo: [], replaceState: [] };
  const listeners: Record<string, () => void> = {};
  const timers: Array<() => void> = [];
  const page = {
    calls,
    listeners,
    timers,
    history: {
      scrollRestoration: "auto",
      state: { kept: true },
      replaceState: (...args: unknown[]) => calls.replaceState.push(args),
    },
    location: { pathname: "/demo", search: "?x=1", hash },
    performance: { getEntriesByType: () => [{ type }] },
    window: {
      scrollTo: (...args: unknown[]) => calls.scrollTo.push(args),
      addEventListener: (name: string, fn: () => void) => {
        listeners[name] = fn;
      },
    },
    setTimeout: (fn: () => void) => timers.push(fn),
  };
  return page;
}

function run(page: Fake) {
  new Function("history", "location", "performance", "window", "setTimeout", RELOAD_TO_TOP_SCRIPT)(
    page.history,
    page.location,
    page.performance,
    page.window,
    page.setTimeout,
  );
}

describe("reload-to-top script", () => {
  it("leaves an ordinary visit alone", () => {
    const page = fakePage("navigate", "#people");
    run(page);
    expect(page.history.scrollRestoration).toBe("auto");
    expect(page.calls.scrollTo).toEqual([]);
    expect(page.calls.replaceState).toEqual([]);
  });

  it("leaves Back and Forward alone", () => {
    const page = fakePage("back_forward");
    run(page);
    expect(page.history.scrollRestoration).toBe("auto");
    expect(page.calls.scrollTo).toEqual([]);
  });

  it("starts a reload at the top and turns scroll memory back on after load", () => {
    const page = fakePage("reload");
    run(page);
    expect(page.history.scrollRestoration).toBe("manual");
    expect(page.calls.scrollTo).toEqual([[{ top: 0, left: 0, behavior: "instant" }]]);
    expect(page.calls.replaceState).toEqual([]);

    expect(page.listeners.load).toBeTypeOf("function");
    page.listeners.load?.();
    expect(page.calls.scrollTo).toHaveLength(2);
    page.timers.forEach((fn) => fn());
    expect(page.history.scrollRestoration).toBe("auto");
  });

  it("drops a #section on reload but keeps the path, query and router state", () => {
    const page = fakePage("reload", "#agents");
    run(page);
    expect(page.calls.replaceState).toEqual([[{ kept: true }, "", "/demo?x=1"]]);
  });
});
