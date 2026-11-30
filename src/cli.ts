#!/usr/bin/env node
import fs from "node:fs";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";
import { diffReports } from "./aggregate.js";
import { formatDiff, formatReport } from "./format.js";
import { profileScript } from "./runner.js";
import type { ProfileReport } from "./types.js";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { version: string };

function printHelp(): void {
  console.log(`Usage: import-prof [options] <script> [script-args...]

Options:
  --json                   Output raw aggregated JSON report
  --tree                   Include package-level import tree
  --builtins               Include Node.js built-in modules in output
  --pkg <name>             Drill down into per-file timings for a package
  --top <n>                Number of rows to display (default: 15)
  --budget <ms>            Exit non-zero if startup wall time exceeds <ms>
  --save <file>            Save JSON report to <file>
  --diff <baseline.json>   Compare current run against a saved baseline report
  --max-regression <ms>    Exit non-zero if wall time regressed by more than <ms>
  --interval <us>          V8 CPU profiler sampling interval in µs (default: 100)
  --runs <n>               Run <n> times and average results (default: 1)
  --node-arg <flag>        Pass a Node.js CLI flag to the target process (repeatable)
  --stop-after <ms>        Flush profile and exit after <ms> ms (useful for servers)
  -v, --version            Show version
  -h, --help               Show this help message`);
}

function parseNumericFlag(
  value: string | undefined,
  name: string,
  min: number,
  integer = false,
): number | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === "") {
    console.error(`Invalid ${name} value: ${value}`);
    process.exit(2);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < min || (integer && !Number.isInteger(num))) {
    console.error(`Invalid ${name} value: ${value}`);
    process.exit(2);
  }
  return num;
}

const argv = process.argv.slice(2);
const valueFlags = new Set([
  "--top",
  "--budget",
  "--interval",
  "--runs",
  "--node-arg",
  "--stop-after",
  "--pkg",
  "--save",
  "--diff",
  "--max-regression",
]);

let scriptIndex = -1;
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (!arg) continue;
  if (arg === "--") {
    scriptIndex = i + 1;
    break;
  }
  if (arg.startsWith("-")) {
    if (valueFlags.has(arg)) i++;
    continue;
  }
  scriptIndex = i;
  break;
}

const ownArgs = scriptIndex === -1 ? argv : argv.slice(0, scriptIndex);
const targetArgs = scriptIndex === -1 ? [] : argv.slice(scriptIndex);

function parseCliArgs(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        json: { type: "boolean", default: false },
        tree: { type: "boolean", default: false },
        builtins: { type: "boolean", default: false },
        pkg: { type: "string" },
        top: { type: "string", default: "15" },
        budget: { type: "string" },
        save: { type: "string" },
        diff: { type: "string" },
        "max-regression": { type: "string" },
        interval: { type: "string", default: "100" },
        runs: { type: "string", default: "1" },
        "node-arg": { type: "string", multiple: true },
        "stop-after": { type: "string" },
        version: { type: "boolean", short: "v", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: true,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  }
}

const normalizedOwnArgs: string[] = [];
for (let i = 0; i < ownArgs.length; i++) {
  const arg = ownArgs[i];
  if (arg === undefined) continue;
  if (arg === "--node-arg" && i + 1 < ownArgs.length) {
    normalizedOwnArgs.push(`--node-arg=${ownArgs[i + 1]}`);
    i++;
  } else {
    normalizedOwnArgs.push(arg);
  }
}

const parsed = parseCliArgs(normalizedOwnArgs);

if (parsed.values.version) {
  console.log(pkg.version);
  process.exit(0);
}

if (parsed.values.help || targetArgs.length === 0) {
  printHelp();
  process.exit(parsed.values.help ? 0 : 2);
}

const top = parseNumericFlag(parsed.values.top, "--top", 1, true) ?? 15;
const budget = parseNumericFlag(parsed.values.budget, "--budget", 0);
const maxRegression = parseNumericFlag(parsed.values["max-regression"], "--max-regression", 0);
const intervalUs = parseNumericFlag(parsed.values.interval, "--interval", 10, true) ?? 100;
const runs = parseNumericFlag(parsed.values.runs, "--runs", 1, true) ?? 1;
const stopAfterMs = parseNumericFlag(parsed.values["stop-after"], "--stop-after", 1, true);

const [targetScript, ...restTargetArgs] = targetArgs;
if (!targetScript) {
  printHelp();
  process.exit(2);
}

const result = profileScript(targetScript, restTargetArgs, {
  intervalUs,
  runs,
  nodeArgs: parsed.values["node-arg"],
  stopAfterMs,
});

if (result.exitCode !== 0 || !result.report) {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (!result.report && result.exitCode === 0) {
    console.error("import-prof: failed to collect profile data from target process.");
  }
  process.exit(result.exitCode || 1);
}

const report = result.report;

if (parsed.values.save) {
  try {
    fs.writeFileSync(parsed.values.save, JSON.stringify(report, null, 2));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`import-prof: failed to write report to "${parsed.values.save}": ${msg}`);
    process.exit(2);
  }
}

const budgetFailed = budget !== undefined && report.summary.wallMs > budget;

if (parsed.values.diff) {
  let baseline: ProfileReport;
  try {
    const raw = JSON.parse(fs.readFileSync(parsed.values.diff, "utf8")) as Partial<ProfileReport>;
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.summary?.wallMs !== "number" ||
      typeof raw.summary?.resolveMs !== "number" ||
      typeof raw.summary?.loadMs !== "number" ||
      typeof raw.summary?.evalCpuMs !== "number" ||
      !Array.isArray(raw.packages)
    ) {
      throw new Error("Invalid baseline report format");
    }
    baseline = raw as ProfileReport;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`import-prof: failed to read baseline "${parsed.values.diff}": ${msg}`);
    process.exit(2);
  }

  const diff = diffReports(baseline, report);
  if (parsed.values.json) {
    console.log(JSON.stringify(diff, null, 2));
  } else {
    let output = formatDiff(diff, {
      top,
      builtins: parsed.values.builtins,
      maxRegression,
    });
    if (budget !== undefined) {
      output += budgetFailed
        ? `\n\nBUDGET FAILED: ${report.summary.wallMs.toFixed(2)}ms exceeded budget of ${budget.toFixed(2)}ms`
        : `\n\nBUDGET PASSED: ${report.summary.wallMs.toFixed(2)}ms <= ${budget.toFixed(2)}ms`;
    }
    console.log(output);
  }
  const regressionFailed = maxRegression !== undefined && diff.wallDeltaMs > maxRegression;
  if (regressionFailed || budgetFailed) {
    process.exit(1);
  }
  process.exit(0);
}

if (parsed.values.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(
    formatReport(report, {
      top,
      tree: parsed.values.tree,
      builtins: parsed.values.builtins,
      pkg: parsed.values.pkg,
      budget,
      cwd: process.cwd(),
    }),
  );
}

if (budgetFailed) {
  process.exit(1);
}
