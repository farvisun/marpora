// Launch and open milestones for `MARPORA_TRACE=1` (src-tauri trace.rs, web/test/appbench.mjs).
// The app's Rust sets `__MARPORA_TRACE__` before the page loads; otherwise nothing is sent.

declare global {
  interface Window {
    __MARPORA_TRACE__?: boolean;
  }
}

const on = typeof window !== "undefined" && window.__MARPORA_TRACE__ === true;

/** Report milestone `what`, reached at `at` (Unix ms; now by default). */
export function mark(what: string, at = performance.timeOrigin + performance.now()) {
  if (!on) return;
  void import("@tauri-apps/api/core").then(({ invoke }) => invoke("trace_mark", { what, at })).catch(() => {});
}

/** Report `what` once `ready` resolves (only when tracing). */
export function markWhen(what: string, ready: () => Promise<unknown>) {
  if (on) void ready().then(() => mark(what));
}

if (on) {
  mark("navigation", performance.timeOrigin);
  mark("script");
}
