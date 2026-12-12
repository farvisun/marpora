// `node test/appbench.mjs [binary]`: launch and open timings and memory of the real app
// (macOS), from the milestones a `MARPORA_TRACE=1` run prints (src-tauri trace.rs,
// web/src/trace.ts). See docs/benchmarks.md. Prints Markdown tables.
//
// Build the app first: `pnpm tauri build --no-bundle` (binary at target/release/marpora).
// Runs in the background (`MARPORA_BACKGROUND=1`), never in front, with a HOME of its
// own so the user's settings and recent files stay untouched.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = new URL("../../", import.meta.url).pathname;
const BINARY = process.argv[2] ?? join(root, "target/release/marpora");
const RUNS = Number(process.env.RUNS ?? 7);
// Short: the app's agent socket lives under HOME, and socket paths are limited to 104 bytes.
const WORK = process.env.APPBENCH_DIR ?? "/tmp/marpora-appbench";
const HOME = join(WORK, "home");
const DOCS = join(WORK, "docs");
mkdirSync(HOME, { recursive: true });
mkdirSync(DOCS, { recursive: true });
// Default settings, but with inline math on, so the math document's `$…$` render.
const CONFIG = join(HOME, "Library/Application Support/app.marpora.editor");
mkdirSync(CONFIG, { recursive: true });
writeFileSync(join(CONFIG, "settings.json"), JSON.stringify({ flavor: { inlineMath: true } }));

// Documents: the fixture once, at 20k lines, and heavy in math, diagrams or slides.
const FIXTURE = readFileSync(join(root, "fixtures/docs/features.md"), "utf8");
const repeat = (fits) => {
  let out = "";
  for (let i = 1; fits(out); i++) out += `${(i === 1 ? FIXTURE : FIXTURE.replace("[TOC]\n", "")).replaceAll("# ", `# Part ${i}: `)}\n`;
  return out;
};
const math = Array.from({ length: 200 }, (_, i) =>
  [
    `## Section ${i + 1}`,
    `Inline $a_${i} + b^{${i}} = \\frac{c}{d}$ and $\\sum_{k=0}^{${i}} k^2$ in text, with $\\alpha_${i}\\beta$ too.`,
    `$$\n\\int_0^{${i + 1}} x^2\\,dx = \\frac{${i + 1}^3}{3}\n$$`,
    `$$\n\\begin{pmatrix} ${i} & 1 \\\\ 0 & ${i} \\end{pmatrix}^n\n$$`,
  ].join("\n\n"),
).join("\n\n");
const diagrams = Array.from({ length: 50 }, (_, i) =>
  `## Diagram ${i + 1}\n\n\`\`\`mermaid\ngraph TD\n  A${i}[Start] --> B${i}{Check ${i}}\n  B${i} -->|yes| C${i}[Done]\n  B${i} -->|no| A${i}\n\`\`\``,
).join("\n\n");
const deck = `---\nmarp: true\n---\n\n${Array.from({ length: 30 }, (_, i) => `# Slide ${i + 1}\n\n- Point one\n- Point $x^${i}$ two\n`).join("\n---\n\n")}`;
const files = {
  small: FIXTURE,
  "20k lines": repeat((s) => s.split("\n").length < 20_000),
  math: math,
  diagrams,
  deck,
};
const paths = {};
for (const [name, text] of Object.entries(files)) {
  paths[name] = join(DOCS, `${name.replace(/\W+/g, "-")}.md`);
  writeFileSync(paths[name], text);
}

const CASES = [
  ["untitled", []],
  ["small", [paths.small]],
  ["20k lines", [paths["20k lines"]]],
  ["math (1,000 formulas)", [paths.math]],
  ["diagrams (50 mermaid)", [paths.diagrams]],
  ["Marp deck (30 slides)", [paths.deck]],
  ["3 windows (small, math, 20k)", [paths.small, paths.math, paths["20k lines"]]],
];
// `ONLY=math,small`: just the cases whose names start with these.
const ONLY = process.env.ONLY?.split(",");
const cases = ONLY ? CASES.filter(([name]) => ONLY.some((o) => name.startsWith(o))) : CASES;
const MILESTONES = ["start", "setup-start", "setup-state", "setup-agent", "setup-menu", "setup-native-menu", "load", "loaded", "window-build", "setup", "ready", "window-built", "navigation", "script", "wasm", "document", "theme", "parsed", "editable", "shown", "mathjax", "settled"];

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** PIDs of WebKit's helper processes (one WebContent per window, plus GPU and Networking). */
function webkitPids() {
  const out = execFileSync("ps", ["-axo", "pid=,comm="], { encoding: "utf8" });
  return new Set(
    out
      .split("\n")
      .filter((l) => /com\.apple\.WebKit\.(WebContent|GPU|Networking)/.test(l))
      .map((l) => Number(l.trim().split(/\s+/)[0])),
  );
}
const kind = (pid) => {
  const comm = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" });
  return comm.match(/com\.apple\.WebKit\.(\w+)/)?.[1] ?? "app";
};
/** Physical footprint in MB, as Activity Monitor's Memory column. */
function footprint(pid) {
  try {
    const out = execFileSync("footprint", ["-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const [, n, unit] = out.match(/Footprint: ([\d.]+) (KB|MB|GB)/) ?? [];
    return Number(n) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit];
  } catch {
    return NaN;
  }
}

/** One launch: milestone times (ms after spawn) and, when `memory`, footprints at idle. */
async function launch(args, windows, memory) {
  const before = webkitPids();
  const t0 = Date.now();
  const app = spawn(BINARY, args, {
    env: { ...process.env, HOME, MARPORA_TRACE: "1", MARPORA_BACKGROUND: "1" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const marks = {};
  const settled = new Set();
  let done;
  const finished = new Promise((r) => (done = r));
  let buffer = "";
  app.stderr.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const m = line.match(/^TRACE (\S+) (\S+) (\S+)/);
      if (!m) continue;
      const [, at, label, what] = m;
      // The first window's milestones; "settled" of every window ends the run.
      if (label === "app" || label === "doc-1") marks[what] ??= Number(at) - t0;
      if (what === "settled") settled.add(label);
      if (settled.size >= windows) {
        marks.all = Number(at) - t0;
        done();
      }
    }
  });
  const timeout = sleep(120_000).then(() => "timeout");
  const outcome = await Promise.race([finished, timeout]);
  let mem;
  if (memory && outcome !== "timeout") {
    await sleep(5000);
    mem = { app: footprint(app.pid) };
    for (const pid of webkitPids()) if (!before.has(pid)) {
      const k = kind(pid);
      mem[k] = (mem[k] ?? 0) + footprint(pid);
    }
  }
  app.kill("SIGTERM");
  await new Promise((r) => (app.exitCode !== null ? r() : app.once("exit", r)));
  await sleep(500);
  if (outcome === "timeout") throw new Error(`timed out: ${args.join(" ")}`);
  return { marks, mem };
}

const timeRows = [];
const memRows = [];
for (const [name, args] of cases) {
  const windows = Math.max(1, args.length);
  // One warm-up launch: the first after a build pays for loading the binary from disk.
  await launch(args, windows, false);
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await launch(args, windows, i === RUNS - 1));
  const at = (k) => median(runs.map((r) => r.marks[k]).filter((v) => v !== undefined));
  const row = Object.fromEntries([...MILESTONES, "all"].map((k) => [k, at(k)]));
  timeRows.push([name, row]);
  const mem = runs.at(-1).mem;
  memRows.push([name, mem]);
  console.error(name, JSON.stringify(row), JSON.stringify(mem));
}

const f = (v) => (v === undefined || Number.isNaN(v) ? "–" : Math.round(v));
console.log(`Median of ${RUNS} launches, ms after spawning the process (first window).\n`);
console.log("| Case | setup | window | page | wasm | document | theme | parsed | editable | window shown | MathJax | settled | all windows settled |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const [name, r] of timeRows)
  console.log(`| ${name} | ${f(r.setup)} | ${f(r["window-built"])} | ${f(r.script)} | ${f(r.wasm)} | ${f(r.document)} | ${f(r.theme)} | ${f(r.parsed)} | ${f(r.editable)} | ${f(r.shown)} | ${f(r.mathjax)} | ${f(r.settled)} | ${f(r.all)} |`);
console.log("\nMemory (physical footprint, MB) 5 s after everything settled.\n");
console.log("| Case | app | WebContent | GPU | Networking | total |\n|---|---|---|---|---|---|");
for (const [name, m] of memRows) {
  const total = Object.values(m ?? {}).reduce((a, b) => a + (Number.isNaN(b) ? 0 : b), 0);
  console.log(`| ${name} | ${f(m?.app)} | ${f(m?.WebContent)} | ${f(m?.GPU)} | ${f(m?.Networking)} | ${f(total)} |`);
}
