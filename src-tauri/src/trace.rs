//! `MARPORA_TRACE=1`: print launch and open milestones to stderr, as
//! `TRACE <unix ms> <label> <what>`, for `web/test/appbench.mjs` (docs/benchmarks.md).
//! The page reports its own milestones through `trace_mark`.

use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Whether milestones are printed.
pub fn enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("MARPORA_TRACE").is_some())
}

/// Milliseconds since the Unix epoch, the clock the page's `performance.timeOrigin` uses.
fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

/// Print milestone `what` of window `label` ("app" for the process), now.
pub fn mark(label: &str, what: &str) {
    if enabled() {
        print(now_ms(), label, what);
    }
}

fn print(at: f64, label: &str, what: &str) {
    eprintln!("TRACE {at:.1} {label} {what}");
}

/// A milestone the page reached at `at` (Unix ms).
#[tauri::command]
pub fn trace_mark(window: tauri::WebviewWindow, what: String, at: f64) {
    if enabled() {
        print(at, window.label(), &what);
    }
}

/// Script that tells the page to report its milestones.
pub fn init_script() -> Option<&'static str> {
    enabled().then_some("window.__MARPORA_TRACE__ = true;")
}
