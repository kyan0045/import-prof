# import-prof

Zero-dependency Node.js ESM & CJS startup and import-cost profiler. See which `import` or `require()` is slowing down your Node.js CLI or app, including top-level evaluation CPU time and not just disk I/O.

[![npm version](https://img.shields.io/npm/v/import-prof.svg)](https://www.npmjs.com/package/import-prof)
[![npm downloads](https://img.shields.io/npm/dm/import-prof.svg)](https://www.npmjs.com/package/import-prof)
[![CI](https://github.com/kyan0045/import-prof/actions/workflows/ci.yml/badge.svg)](https://github.com/kyan0045/import-prof/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/kyan0045/import-prof.svg)](./LICENSE)

## Installation

Requires **Node.js >= 22.15.0**.

```bash
npm i -D import-prof
```

Or run it directly without installing:

```bash
npx import-prof ./dist/cli.js --help
```

## Usage

```bash
npx import-prof ./dist/cli.js --help
```

### Example Output

```text
Startup: 100.32ms wall | 52 modules (24 ESM, 2 CJS, 0 JSON, 26 built-in)
Breakdown: resolve 4.17ms | load I/O 3.11ms | eval CPU 73.00ms | GC 2.52ms | profiler 10.61ms

Package             Files  Format    Resolve    Load  Eval CPU    Total    Size
------------------  -----  --------  -------  ------  --------  -------  ------
heavy-esm               1  module     0.39ms  0.14ms   33.36ms  33.89ms   465 B
heavy-cjs               1  commonjs   0.57ms  0.09ms   26.87ms  27.53ms   296 B
@scoped/barrel-pkg     21  module     2.06ms  2.35ms    0.00ms   4.41ms  1.1 KB
fast-esm                1  module     0.70ms  0.27ms    0.00ms   0.97ms    30 B
(app)                   1  module     0.19ms  0.17ms    0.17ms   0.54ms   314 B
cjs-req-esm             1  commonjs   0.22ms  0.08ms    0.00ms   0.30ms    77 B
(26 Node built-in modules hidden; pass --builtins to include)

Package Import Tree (top chains):
(app) (0.54ms)
├─ heavy-esm (33.89ms)
├─ heavy-cjs (27.53ms)
├─ @scoped/barrel-pkg (4.41ms)
├─ fast-esm (0.97ms)
└─ cjs-req-esm (0.30ms)
   └─ fast-esm (0.97ms)
```

### Options

| Flag | Description |
| :--- | :--- |
| `--json` | Output raw aggregated JSON report |
| `--tree` | Include package-level import tree |
| `--builtins` | Include `node:*` built-in modules in output |
| `--pkg <name>` | Drill down into per-file timings for one package |
| `--top <n>` | Number of rows to display (default: `15`) |
| `--budget <ms>` | Exit non-zero if startup wall time exceeds `<ms>` |
| `--save <file>` | Save JSON report to `<file>` |
| `--diff <baseline.json>` | Compare current run against a saved baseline report |
| `--max-regression <ms>` | Exit non-zero if wall time regressed by more than `<ms>` |
| `--interval <us>` | V8 CPU profiler sampling interval in µs (default: `100`) |
| `--runs <n>` | Run `<n>` times and average results to reduce jitter (default: `1`) |
| `--node-arg <flag>` | Pass a Node.js CLI flag to the target process (repeatable) |
| `--stop-after <ms>` | Flush profile and exit after `<ms>` ms (useful for servers) |

### Programmatic API

```ts
import { profileScript, formatReport, diffReports, mergeReports } from "import-prof";

const { report } = profileScript("./dist/cli.js", ["--help"], {
  runs: 3,
  nodeArgs: ["--conditions=production"],
});
if (report) {
  console.log(formatReport(report, { tree: true, cwd: process.cwd() }));
}
```

`profileScript` also accepts `stopAfterMs` to automatically flush and exit long-running processes.

## How It Works

- Classic tools like `time-require` only hook CommonJS `Module._load` and don't work on native ESM.
- A plain `module.registerHooks()` `load` hook only measures file reading, missing V8 parse/compile/top-level evaluation (e.g. regex compilation, schema setup).
- `node --cpu-prof` gives raw flamegraphs rather than a package-level summary or CI regression gate.

`import-prof` combines three built-ins in-process with zero runtime dependencies:

1. `module.registerHooks({ resolve, load })` for ESM/CJS/JSON resolution, load I/O timing, byte sizes, and the import graph.
2. `Module._load` wrapping for exact synchronous CJS self/inclusive timing and `require(esm)` edges.
3. `node:inspector` CPU sampling (`Profiler.start` / `Profiler.stop`) to attribute V8 parse and top-level evaluation CPU time back to each package, while separating profiler self-overhead (`node:inspector`).

## Caveats

- **Profiles until process exit:** `import-prof` flushes its report on process `exit`, `SIGINT`, or `SIGTERM`. For long-running servers, pass `--stop-after <ms>` (or press `Ctrl+C`), or profile a short-lived entrypoint that imports your app and exits.
- **Sampling variance:** V8 CPU profiling uses time-based sampling (default `100 µs`). Very fast modules (< 1 ms) may show `0.00ms` eval CPU simply because no sample landed in them. Use `--runs <n>` to average across multiple runs.
- **Profiler overhead:** Attaching `node:inspector` and `registerHooks` adds fixed startup overhead (~60-100 ms on small scripts). Use `--diff` against a baseline collected with `import-prof` rather than comparing profiled wall time to unprofiled `node` wall time.

## Links

- [NPM](https://www.npmjs.com/package/import-prof)
- [GitHub](https://github.com/kyan0045/import-prof)

## Contributing

Pull requests are always welcome. For major changes, please open an issue first to discuss what you would like to change.

Please make sure to update tests as appropriate.

## License

[GPL-3.0-or-later](https://www.gnu.org/licenses/gpl-3.0.en.html) © 2026 Kyan Bosman
