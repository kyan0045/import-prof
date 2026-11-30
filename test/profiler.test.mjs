import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  aggregateReport,
  diffReports,
  extractPackageName,
  formatReport,
  mergeReports,
  normalizeUrl,
  parseCpuProfile,
  profileScript,
} from "../dist/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const binPath = path.join(rootDir, "dist", "cli.js");
const demoEntry = path.join(rootDir, "test", "fixtures", "demo-app", "entry.mjs");

test("normalizeUrl converts absolute paths to file:// and keeps URLs intact", () => {
  assert.equal(normalizeUrl("node:fs"), "node:fs");
  assert.equal(normalizeUrl("file:///tmp/app.mjs"), "file:///tmp/app.mjs");
  assert.equal(normalizeUrl("/tmp/app.mjs"), pathToFileURL("/tmp/app.mjs").href);
  assert.equal(normalizeUrl(""), "");
});

test("extractPackageName handles builtins, scoped/unscoped node_modules, and app files", () => {
  assert.equal(extractPackageName("node:perf_hooks"), "node:perf_hooks");
  assert.equal(extractPackageName("file:///proj/node_modules/chalk/source/index.js"), "chalk");
  assert.equal(
    extractPackageName("file:///proj/node_modules/@scope/pkg/dist/index.js"),
    "@scope/pkg",
  );
  assert.equal(
    extractPackageName("file:///proj/node_modules/a/node_modules/@b/c/index.js"),
    "@b/c",
  );
  assert.equal(extractPackageName("file:///proj/src/index.mjs"), "(app)");
});

test("parseCpuProfile attributes selfMs, totalMs, GC, and separates profiler overhead", () => {
  const preloadDir = "file:///proj/dist/";
  const profile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "" }, children: [2, 5, 6] },
      { id: 2, callFrame: { functionName: "entry", url: "file:///app/entry.mjs" }, children: [3] },
      {
        id: 3,
        callFrame: { functionName: "init", url: "file:///app/node_modules/foo/index.js" },
        children: [4],
      },
      {
        id: 4,
        callFrame: { functionName: "compile", url: "file:///app/node_modules/bar/index.js" },
        children: [],
      },
      { id: 5, callFrame: { functionName: "(garbage collector)", url: "" }, children: [] },
      { id: 6, callFrame: { functionName: "stop", url: "node:inspector" }, children: [7] },
      {
        id: 7,
        callFrame: { functionName: "onExit", url: "file:///proj/dist/preload.js" },
        children: [],
      },
    ],
    samples: [4, 3, 5, 6, 7],
    timeDeltas: [10000, 5000, 2000, 8000, 3000],
  };

  const cpu = parseCpuProfile(profile, preloadDir);
  assert.equal(cpu.gcMs, 2);
  assert.equal(cpu.profilerOverheadMs, 11);
  assert.equal(cpu.byUrl.has("node:inspector"), false);
  assert.equal(cpu.byUrl.has("file:///proj/dist/preload.js"), false);
  assert.equal(cpu.byUrl.get("file:///app/node_modules/bar/index.js")?.selfMs, 10);
  assert.equal(cpu.byUrl.get("file:///app/node_modules/foo/index.js")?.totalMs, 15);
});

test("diffReports computes added, removed, changed packages and deltas", () => {
  const base = aggregateReport({
    wallMs: 100,
    modules: [
      {
        url: "file:///app/node_modules/a/index.js",
        format: "module",
        resolveMs: 5,
        loadMs: 5,
        bytes: 100,
      },
      {
        url: "file:///app/node_modules/b/index.js",
        format: "module",
        resolveMs: 10,
        loadMs: 10,
        bytes: 200,
      },
    ],
  });
  const curr = aggregateReport({
    wallMs: 130,
    modules: [
      {
        url: "file:///app/node_modules/a/index.js",
        format: "module",
        resolveMs: 15,
        loadMs: 15,
        bytes: 100,
      },
      {
        url: "file:///app/node_modules/c/index.js",
        format: "module",
        resolveMs: 8,
        loadMs: 2,
        bytes: 50,
      },
    ],
  });

  const diff = diffReports(base, curr);
  assert.equal(diff.wallDeltaMs, 30);
  const byName = new Map(diff.packages.map((p) => [p.name, p]));
  assert.equal(byName.get("a")?.status, "changed");
  assert.equal(byName.get("a")?.deltaMs, 20);
  assert.equal(byName.get("b")?.status, "removed");
  assert.equal(byName.get("c")?.status, "added");
});

test("CLI --json profiles demo-app ESM, CJS, scoped barrel, and require(esm)", () => {
  const res = spawnSync(process.execPath, [binPath, "--json", demoEntry], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);

  const report = JSON.parse(res.stdout);
  assert.ok(report.summary.wallMs > 0);
  assert.ok(report.summary.profilerOverheadMs >= 0);
  assert.equal(
    report.summary.esmCount +
      report.summary.cjsCount +
      report.summary.jsonCount +
      report.summary.builtinCount +
      report.summary.otherCount,
    report.summary.moduleCount,
  );

  const byPkg = new Map(report.packages.map((p) => [p.name, p]));
  assert.equal(byPkg.has("node:inspector"), false);

  const heavyEsm = byPkg.get("heavy-esm");
  assert.ok(heavyEsm && heavyEsm.evalSelfMs >= 15);
  assert.ok(heavyEsm.loadMs < 15);

  const heavyCjs = byPkg.get("heavy-cjs");
  assert.ok(heavyCjs && heavyCjs.cjsSelfMs >= 15 && heavyCjs.evalSelfMs >= 10);

  const barrel = byPkg.get("@scoped/barrel-pkg");
  assert.ok(barrel && barrel.files >= 20);
  assert.ok(byPkg.has("cjs-req-esm"));
});

test("CLI default output hides built-ins, --builtins shows them, --pkg drills down", () => {
  const defRes = spawnSync(process.execPath, [binPath, demoEntry], { encoding: "utf8" });
  assert.equal(defRes.status, 0, defRes.stderr);
  assert.doesNotMatch(defRes.stdout, /node:internal\//);
  assert.match(defRes.stdout, /built-in modules hidden/);

  const builtRes = spawnSync(process.execPath, [binPath, "--builtins", "--top", "40", demoEntry], {
    encoding: "utf8",
  });
  assert.equal(builtRes.status, 0, builtRes.stderr);
  assert.match(builtRes.stdout, /node:/);

  const pkgRes = spawnSync(
    process.execPath,
    [binPath, "--pkg", "@scoped/barrel-pkg", "--top", "5", demoEntry],
    { encoding: "utf8" },
  );
  assert.equal(pkgRes.status, 0, pkgRes.stderr);
  assert.match(pkgRes.stdout, /Files in @scoped\/barrel-pkg/);
  assert.match(pkgRes.stdout, /and \d+ more files/);
});

test("aggregateReport splits builtinEvalCpuMs, counts otherCount, and formatReport roots tree at entryUrl package", () => {
  const report = aggregateReport({
    wallMs: 60,
    entryUrl: "file:///app/node_modules/eslint/bin/eslint.js",
    modules: [
      {
        url: "file:///app/node_modules/eslint/bin/eslint.js",
        format: "unknown",
        resolveMs: 1,
        loadMs: 1,
        bytes: 50,
      },
      {
        url: "file:///app/node_modules/uri-js/index.js",
        format: "commonjs",
        resolveMs: 1,
        loadMs: 1,
        bytes: 100,
      },
      {
        url: "node:internal/modules/cjs/loader",
        format: "builtin",
        resolveMs: 0,
        loadMs: 0,
        bytes: 0,
      },
    ],
    edges: [
      {
        from: "file:///app/node_modules/eslint/bin/eslint.js",
        to: "file:///app/node_modules/uri-js/index.js",
      },
      {
        from: "file:///app/node_modules/eslint/bin/eslint.js",
        to: "node:internal/modules/cjs/loader",
      },
    ],
    cpuProfile: {
      nodes: [
        { id: 1, callFrame: { functionName: "(root)", url: "" }, children: [2, 3] },
        {
          id: 2,
          callFrame: { functionName: "parse", url: "file:///app/node_modules/uri-js/index.js" },
          children: [],
        },
        {
          id: 3,
          callFrame: { functionName: "load", url: "node:internal/modules/cjs/loader" },
          children: [],
        },
      ],
      samples: [2, 3],
      timeDeltas: [12000, 40000],
    },
  });

  assert.equal(report.summary.otherCount, 1);
  assert.equal(
    report.summary.esmCount +
      report.summary.cjsCount +
      report.summary.jsonCount +
      report.summary.builtinCount +
      report.summary.otherCount,
    report.summary.moduleCount,
  );
  assert.equal(report.summary.evalCpuMs, 12);
  assert.equal(report.summary.builtinEvalCpuMs, 40);

  const formatted = formatReport(report, { tree: true });
  assert.match(formatted, /1 other/);
  assert.match(formatted, /eval CPU 12\.00ms \| node internals 40\.00ms/);
  assert.match(formatted, /Package Import Tree \(top chains\):\neslint \(/);
  assert.doesNotMatch(formatted, /Package Import Tree \(top chains\):\nnode:internal/);
});

test("CLI --save, --diff, --max-regression, --budget, and --tree work end-to-end", () => {
  const tmpBaseline = path.join(os.tmpdir(), `import-prof-base-${process.pid}.json`);
  try {
    const saveRes = spawnSync(
      process.execPath,
      [binPath, "--save", tmpBaseline, "--tree", demoEntry],
      {
        encoding: "utf8",
      },
    );
    assert.equal(saveRes.status, 0, saveRes.stderr);
    assert.match(saveRes.stdout, /Package Import Tree/);
    assert.ok(fs.existsSync(tmpBaseline));

    // Modify saved baseline wallMs to 1ms to trigger --max-regression failure deterministically
    const baseJson = JSON.parse(fs.readFileSync(tmpBaseline, "utf8"));
    baseJson.summary.wallMs = 1;
    fs.writeFileSync(tmpBaseline, JSON.stringify(baseJson));

    const regRes = spawnSync(
      process.execPath,
      [binPath, "--diff", tmpBaseline, "--max-regression", "5", demoEntry],
      { encoding: "utf8" },
    );
    assert.equal(regRes.status, 1);
    assert.match(regRes.stdout, /REGRESSION FAILED/);

    const failBudget = spawnSync(process.execPath, [binPath, "--budget", "1", demoEntry], {
      encoding: "utf8",
    });
    assert.equal(failBudget.status, 1);
    assert.match(failBudget.stdout, /BUDGET FAILED/);

    const passBudget = spawnSync(process.execPath, [binPath, "--budget", "10000", demoEntry], {
      encoding: "utf8",
    });
    assert.equal(passBudget.status, 0, passBudget.stderr);
    assert.match(passBudget.stdout, /BUDGET PASSED/);
  } finally {
    fs.rmSync(tmpBaseline, { force: true });
  }
});

test("profileScript normalizes bare CJS built-ins, hides env vars, and handles non-zero exits", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-prof-cjs-"));
  try {
    const okScript = path.join(tmpDir, "ok.cjs");
    fs.writeFileSync(
      okScript,
      `const fs = require("fs");
console.log(JSON.stringify({
  hasFs: typeof fs.readFileSync === "function",
  hasOut: "IMPORT_PROF_OUT" in process.env,
  hasInterval: "IMPORT_PROF_INTERVAL" in process.env,
  args: process.argv.slice(2),
}));
`,
    );

    const okRes = profileScript(okScript, ["--help", "foo"]);
    assert.equal(okRes.exitCode, 0, okRes.stderr);
    assert.ok(okRes.report);
    const parsedOut = JSON.parse(okRes.stdout.trim());
    assert.equal(parsedOut.hasFs, true);
    assert.equal(parsedOut.hasOut, false);
    assert.equal(parsedOut.hasInterval, false);
    assert.deepEqual(parsedOut.args, ["--help", "foo"]);

    const pkgNames = new Set(okRes.report.packages.map((p) => p.name));
    assert.ok(pkgNames.has("node:fs"));
    const appMods = okRes.report.modules.filter((m) => m.packageName === "(app)");
    assert.equal(
      appMods.some((m) => m.url.endsWith("/fs")),
      false,
    );

    const failScript = path.join(tmpDir, "fail.cjs");
    fs.writeFileSync(failScript, `console.error("boom"); process.exit(3);\n`);
    const failRes = profileScript(failScript);
    assert.equal(failRes.exitCode, 3);
    assert.equal(failRes.report, null);
    assert.match(failRes.stderr, /boom/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("aggregateReport computes package-level evalTotalMs across files and deduplicates edges", () => {
  const report = aggregateReport({
    wallMs: 25,
    modules: [
      {
        url: "file:///app/node_modules/multi/a.js",
        format: "module",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
      {
        url: "file:///app/node_modules/multi/b.js",
        format: "module",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
    ],
    edges: [
      { from: "/app/entry.mjs", to: "file:///app/node_modules/multi/a.js" },
      { from: "file:///app/entry.mjs", to: "/app/node_modules/multi/a.js" },
    ],
    cpuProfile: {
      nodes: [
        { id: 1, callFrame: { functionName: "(root)", url: "" }, children: [2, 3] },
        {
          id: 2,
          callFrame: { functionName: "initA", url: "file:///app/node_modules/multi/a.js" },
          children: [],
        },
        {
          id: 3,
          callFrame: { functionName: "initB", url: "file:///app/node_modules/multi/b.js" },
          children: [],
        },
      ],
      samples: [2, 3],
      timeDeltas: [4000, 6000],
    },
  });

  const multiPkg = report.packages.find((p) => p.name === "multi");
  assert.ok(multiPkg);
  assert.equal(multiPkg.evalTotalMs, 10);
  assert.equal(report.edges.length, 1);
});

test("formatReport shows relative (app) paths with cwd and marks repeated subtrees in --tree", () => {
  const report = aggregateReport({
    wallMs: 20,
    modules: [
      { url: "file:///repo/src/a/index.js", format: "module", resolveMs: 1, loadMs: 1, bytes: 10 },
      { url: "file:///repo/src/b/index.js", format: "module", resolveMs: 1, loadMs: 1, bytes: 10 },
      {
        url: "file:///repo/node_modules/shared/index.js",
        format: "module",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
      {
        url: "file:///repo/node_modules/other/index.js",
        format: "module",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
      {
        url: "file:///repo/node_modules/leaf/index.js",
        format: "module",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
    ],
    edges: [
      { from: "file:///repo/src/a/index.js", to: "file:///repo/node_modules/shared/index.js" },
      { from: "file:///repo/src/a/index.js", to: "file:///repo/node_modules/other/index.js" },
      {
        from: "file:///repo/node_modules/other/index.js",
        to: "file:///repo/node_modules/shared/index.js",
      },
      {
        from: "file:///repo/node_modules/shared/index.js",
        to: "file:///repo/node_modules/leaf/index.js",
      },
    ],
  });

  const pkgOut = formatReport(report, { pkg: "(app)", cwd: "/repo" });
  assert.match(pkgOut, /src\/a\/index\.js/);
  assert.match(pkgOut, /src\/b\/index\.js/);

  const treeOut = formatReport(report, { tree: true });
  assert.match(treeOut, /shared \(2\.00ms\) \(see above\)/);
});

test("CLI validates flags, forwards -- args, and handles --diff errors and --budget together", () => {
  const helpRes = spawnSync(process.execPath, [binPath, "--help"], { encoding: "utf8" });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /Usage: import-prof/);

  const verRes = spawnSync(process.execPath, [binPath, "--version"], { encoding: "utf8" });
  assert.equal(verRes.status, 0);
  assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+/);

  for (const badArgs of [
    ["--top", "0", demoEntry],
    ["--top", "1.5", demoEntry],
    ["--budget", "", demoEntry],
    ["--diff", "/nonexistent/baseline-xyz.json", demoEntry],
  ]) {
    const res = spawnSync(process.execPath, [binPath, ...badArgs], { encoding: "utf8" });
    assert.equal(res.status, 2, `Expected exit 2 for ${badArgs.join(" ")}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-prof-cli-"));
  try {
    const echoScript = path.join(tmpDir, "echo.mjs");
    fs.writeFileSync(echoScript, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const fwdRes = spawnSync(
      process.execPath,
      [binPath, "--json", "--", echoScript, "--help", "--top"],
      { encoding: "utf8" },
    );
    assert.equal(fwdRes.status, 0, fwdRes.stderr);
    const report = JSON.parse(fwdRes.stdout);
    assert.ok(report.summary.wallMs > 0);

    const baselinePath = path.join(tmpDir, "baseline.json");
    fs.writeFileSync(baselinePath, JSON.stringify(report));
    const diffJsonRes = spawnSync(
      process.execPath,
      [binPath, "--diff", baselinePath, "--json", "--budget", "1", demoEntry],
      { encoding: "utf8" },
    );
    assert.equal(diffJsonRes.status, 1);
    const diffJson = JSON.parse(diffJsonRes.stdout);
    assert.equal(typeof diffJson.wallDeltaMs, "number");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("mergeReports averages timings across runs and deduplicates edges", () => {
  const r1 = aggregateReport({
    wallMs: 100,
    modules: [
      {
        url: "file:///app/node_modules/a/index.js",
        format: "module",
        resolveMs: 10,
        loadMs: 20,
        bytes: 100,
      },
    ],
    edges: [{ from: "file:///app/entry.mjs", to: "file:///app/node_modules/a/index.js" }],
  });
  const r2 = aggregateReport({
    wallMs: 200,
    modules: [
      {
        url: "file:///app/node_modules/a/index.js",
        format: "module",
        resolveMs: 30,
        loadMs: 40,
        bytes: 150,
      },
    ],
    edges: [{ from: "file:///app/entry.mjs", to: "file:///app/node_modules/a/index.js" }],
  });

  const merged = mergeReports([r1, r2]);
  assert.equal(merged.summary.runs, 2);
  assert.equal(merged.summary.wallMs, 150);
  assert.equal(merged.summary.resolveMs, 20);
  assert.equal(merged.summary.loadMs, 30);
  assert.equal(merged.packages[0]?.bytes, 150);
  assert.equal(merged.edges.length, 1);
});

test("profileScript forwards nodeArgs and flushes long-running scripts on stopAfterMs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-prof-opts-"));
  try {
    const execArgScript = path.join(tmpDir, "exec-argv.mjs");
    fs.writeFileSync(
      execArgScript,
      "console.log(JSON.stringify({ hasNoWarnings: process.execArgv.includes('--no-warnings') }));\n",
    );
    const argRes = profileScript(execArgScript, [], { nodeArgs: ["--no-warnings"] });
    assert.equal(argRes.exitCode, 0, argRes.stderr);
    assert.equal(JSON.parse(argRes.stdout.trim()).hasNoWarnings, true);

    const serverScript = path.join(tmpDir, "server.mjs");
    fs.writeFileSync(serverScript, "setInterval(() => {}, 1000);\n");
    const stopRes = profileScript(serverScript, [], { stopAfterMs: 150 });
    assert.equal(stopRes.exitCode, 0, stopRes.stderr);
    assert.ok(stopRes.report);
    assert.ok(stopRes.report.summary.wallMs >= 100);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --runs averages reports and validates --runs / --stop-after", () => {
  const runsRes = spawnSync(process.execPath, [binPath, "--runs", "2", demoEntry], {
    encoding: "utf8",
  });
  assert.equal(runsRes.status, 0, runsRes.stderr);
  assert.match(runsRes.stdout, /\(avg of 2 runs\)/);

  const runsJsonRes = spawnSync(process.execPath, [binPath, "--runs", "2", "--json", demoEntry], {
    encoding: "utf8",
  });
  assert.equal(runsJsonRes.status, 0, runsJsonRes.stderr);
  const report = JSON.parse(runsJsonRes.stdout);
  assert.equal(report.summary.runs, 2);

  for (const bad of [
    ["--runs", "0", demoEntry],
    ["--stop-after", "0", demoEntry],
  ]) {
    const res = spawnSync(process.execPath, [binPath, ...bad], { encoding: "utf8" });
    assert.equal(res.status, 2);
  }

  for (const nodeArgForm of [
    ["--node-arg", "--no-warnings", demoEntry],
    ["--node-arg=--no-warnings", demoEntry],
  ]) {
    const res = spawnSync(process.execPath, [binPath, ...nodeArgForm], { encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-prof-badbase-"));
  try {
    const badBase = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badBase, JSON.stringify({ summary: { wallMs: 10 }, packages: [] }));
    const res = spawnSync(process.execPath, [binPath, "--diff", badBase, demoEntry], {
      encoding: "utf8",
    });
    assert.equal(res.status, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("aggregateReport and mergeReports count native TypeScript formats in esmCount/cjsCount", () => {
  const r1 = aggregateReport({
    wallMs: 10,
    modules: [
      { url: "file:///app/a.ts", format: "module-typescript", resolveMs: 1, loadMs: 1, bytes: 10 },
      {
        url: "file:///app/b.cts",
        format: "commonjs-typescript",
        resolveMs: 1,
        loadMs: 1,
        bytes: 10,
      },
    ],
  });
  assert.equal(r1.summary.esmCount, 1);
  assert.equal(r1.summary.cjsCount, 1);

  const merged = mergeReports([r1, r1]);
  assert.equal(merged.summary.esmCount, 1);
  assert.equal(merged.summary.cjsCount, 1);
});
