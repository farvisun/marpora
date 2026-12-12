# Benchmarks

How fast Marpora opens, types in and saves large documents, measured against the targets
in the plan. Both benchmarks build their documents by repeating
[fixtures/docs/features.md](../fixtures/docs/features.md), which has every kind of block
(math, diagrams, code fences, tables, footnotes, HTML). Each repeat's headings are
renamed `Part n: …`. Only the first repeat keeps its `[TOC]`: a table of contents in every
repeat lists every heading hundreds of times over, which no real document does.

## Running them

```sh
# Rust: parsing, the block index, patches, diffs (release build).
cargo run --release -q -p marpora-core --example bench

# The editor in Playwright WebKit (the engine of the app's WKWebView), on a production
# build served by `vite preview`. The in-memory backend stands in for the app's Rust.
cd web
pnpm build
pnpm exec vite preview --port 4173 &
NO_PROXY=localhost node test/bench.mjs
```

The web benchmark takes several minutes, nearly all of it in the 5 MB case.

## The app: launch, open and memory

`web/test/appbench.mjs` launches the real release app (macOS) and reads the milestones it
prints with `MARPORA_TRACE=1` (`src-tauri/src/trace.rs`, `web/src/trace.ts`): when the
window is built, the page starts, the document arrives, is parsed and editable, the window
shows, MathJax is up and the formulas on screen are rendered ("settled"). Then it reads the
physical footprint (Activity Monitor's Memory) of the app and its WebKit processes.

```sh
pnpm --dir web tauri build --no-bundle     # target/release/marpora
cd web && node test/appbench.mjs            # RUNS=7 by default; ONLY=math,small picks cases
```

It runs the app in the background (`MARPORA_BACKGROUND=1`, never in front) with a `HOME`
of its own under `/tmp/marpora-appbench`, so your settings and recent files stay untouched;
that settings file turns inline math on. Cases: an untitled window, the fixture once, the
fixture at 20k lines, 1,000 formulas (200 sections of 3 inline and 2 display), 50 mermaid
diagrams, a 30-slide Marp deck, and three files at once.

Measured on 2026-12-12 on an Apple Silicon Mac, median of 7 launches, in ms after the
process was spawned. Launch times vary by about ±40 ms from run to run.

| Case | Editable, before → after | Settled, before → after | Memory (MB), before → after |
|---|---|---|---|
| Untitled | 383 → 384 | 393 → 392 | 97 → 91 |
| Fixture once | 392 → 318 | 505 → 411 | 178 → 176 |
| 20k lines | 1,083 → 699 | 4,549 → 1,757 | 576 → 506 |
| 1,000 formulas | 474 → 382 | 5,254 → 1,170 | 538 → 390 |
| 50 diagrams | 408 → 399 | 437 → 423 | 166 → 168 |
| Marp deck | 421 → 400 | 600 → 485 | 185 → 180 |
| Three windows | 652 → 503 | 6,160 → 2,014 | 1,248 → 1,022 |

Where a launch goes: about 70 ms of Tauri start-up before `setup`, 10 ms of menus,
about 115 ms creating the WKWebView, 120 ms loading the page, then 30–60 ms to an editable
small document. Of a window's memory, about 44 MB is an empty page and about 40 MB more is
WebKit's tiles once a screen of text is drawn, whatever the text.

What changed:

- **Inline formulas render when they come near the screen**, as diagrams do; export and
  print render the rest first. Their preview under the TeX is filled only while a formula
  is selected, not kept as a second copy.
- **MathJax starts loading as soon as the theme is up** when the document has math,
  instead of when the first formula asks for it. Earlier, it held up the theme's style
  sheet.
- **Direction decorations only where a block differs** from what it inherits. One
  decoration per block made ProseMirror's `DecorationSet.create` (blocks × decorations)
  take about 125 ms on 20k lines.
- **The core splits documents with `marpora_md::block_spans`**, without building the
  ProseMirror tree it threw away: open (block index) went from 9 to 5 ms at 20k lines and
  157 to 96 ms at 5 MB.
- **Windows open hidden and show with their document**, so there is no blank white
  window first (1.5 s fallback if the page never reports ready).
- **The settings and the document load while the parser compiles**, and the document
  parses while the theme's style sheet loads.
- **Moving the cursor no longer re-renders the slide preview** or rebuilds the outline;
  only document changes do.

Left as they are: hidden MathML for screen readers is about a quarter of each formula's
DOM nodes and memory (`assistiveMml` in `web/src/math.ts`, as Typora has it). The big
remaining costs are the DOM of very long documents (see below) and one WebKit process per
window.

## Results

Measured on 2026-10-29 on an Apple Silicon Mac. The web numbers are from headless
WebKit, which paints in software; the app's GPU-composited window may differ.

| Rust (release, median of 7) | Time |
|---|---|
| Parse to ProseMirror JSON, 20k lines | 9.36 ms |
| Serialize the whole document, 20k lines | 5.52 ms |
| Open (block index), 20k lines | 8.98 ms |
| Parse to ProseMirror JSON, 5 MB | 156.62 ms |
| Serialize the whole document, 5 MB | 90.37 ms |
| Open (block index), 5 MB | 157.15 ms |
| Apply a keystroke (one block), 20k lines | 0.2 µs |
| Text for saving, 20k lines | 44.9 µs |
| Outside edit (diff to blocks), 20k lines | 9.01 ms |

| Editor (WebKit, production build) | Time |
|---|---|
| Startup to an editable document (median of 7) | 60 ms |
| Open, 20k lines (316 KB) | 536 ms |
| Keystroke to frame, 20k lines: p50 / p99 | 31 ms / 247 ms |
| Open, 5 MB | 54.4 s |
| Keystroke to frame, 5 MB: p50 / p99 | 2.9 s / 16.8 s |

"Keystroke to frame" runs from `keydown` until a task after the next animation frame, so it
includes ProseMirror's update, style, layout and paint.

## Against the targets

| Target | Result |
|---|---|
| Cold start under 300 ms | **Missed:** about 320–390 ms from spawning the process to an editable window (`appbench.mjs`, above), of which about 185 ms is Tauri and WKWebView start-up before the page loads. The editor itself is ready 60 ms after the page loads. |
| Keystroke to paint p99 under 16 ms, 20k lines | **Missed:** p50 31 ms, p99 247 ms. In a Chromium profile the slowest keystrokes were the first formulas rendered after the jump into the document, which measure the page once. |
| 5 MB opens in under 1 s | **Missed** in the editor (54 s). The Rust side takes 157 ms, so the time is in building and laying out about 700,000 DOM nodes. |
| Idle memory under 120 MB | **Met** for an untitled window: 91 MB with all its processes (app 30, WebContent 44, GPU 11, Networking 6). A small document with a screen of text: 176 MB. |

## What changed after the first run

The first run, with a `[TOC]` in every repeat, gave p50 84 ms and p99 5.8 s per keystroke
on 20k lines, and the 5 MB case did not finish. Profiling found:

- **Formula metrics:** MathJax measured the page for every inline formula, a full layout
  each time. It now measures once for inline math and once for display math (`web/src/math.ts`).
- **Tables of contents:** every `[TOC]` scanned the document's headings on every change.
  One scan is now shared by all of them (`web/src/editor/nodeviews.ts`).
- **Decorations:** the inline HTML decorations and the task list checkboxes were rebuilt
  for the whole document on every keystroke. Now only the blocks an edit touched are
  rebuilt (`web/src/editor/blockwise.ts`).
- **Word count:** the status bar re-counted the whole text on each refresh. Counts are now
  cached per block (`countDoc` in `web/src/chrome/store.ts`).

On the same document these took a keystroke from p50 84 ms to 42 ms.

**Tried and dropped:** `content-visibility: auto` on top-level blocks made typing slower
in WebKit (p50 311 ms). It also changes layout (margins stop collapsing through
blockquotes and lists) and clips popovers.

## What is left

- **Very large files.** Above a few megabytes the editor builds too much DOM. The plan's
  fallback is to open such files in source mode, whose CodeMirror editor draws only the
  lines on screen, and to warn before switching to the rich view.
- **Native typing cost.** About 9 ms of each keystroke on 20k lines is WebKit's own
  editing work, between `keypress` and `beforeinput`, before Marpora sees the input.
