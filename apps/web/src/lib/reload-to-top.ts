/**
 * A refresh opens the page at the top.
 *
 * Browsers remember how far down a page you were and jump back there on a
 * reload (`history.scrollRestoration = "auto"`), and a reload of a URL with a
 * `#section` jumps to that section. PayLine wants every refresh to start at
 * the top instead.
 *
 * This runs as an inline script in <head>, before the page paints, and only
 * on a reload. It turns the browser's scroll memory off for that one load,
 * drops any `#section` from the URL, scrolls to the top, and turns scroll
 * memory back on once the page has loaded, so Back and Forward still return
 * you to where you were.
 */
export const RELOAD_TO_TOP_SCRIPT = `(function () {
  try {
    var nav = performance.getEntriesByType("navigation")[0];
    if (!nav || nav.type !== "reload" || !("scrollRestoration" in history)) return;
    history.scrollRestoration = "manual";
    if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
    var toTop = function () {
      try { window.scrollTo({ top: 0, left: 0, behavior: "instant" }); } catch (e) { window.scrollTo(0, 0); }
    };
    toTop();
    window.addEventListener("load", function () {
      toTop();
      setTimeout(function () { history.scrollRestoration = "auto"; }, 0);
    }, { once: true });
  } catch (e) {}
})();`;
