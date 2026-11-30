import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { aggregateReport, mergeReports } from "./aggregate.js";
import type {
  ProfileOptions,
  ProfileReport,
  ProfileRunResult,
  RawProfilePayload,
} from "./types.js";

function runOnce(
  scriptPath: string,
  args: string[],
  options: ProfileOptions,
): { result: ProfileRunResult; interrupted: boolean } {
  const intervalUs = options.intervalUs ?? 100;
  const cwd = options.cwd ?? process.cwd();
  const preloadUrl = new URL("./preload.js", import.meta.url).href;
  const outFile = path.join(
    os.tmpdir(),
    `import-prof-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );

  const env: NodeJS.ProcessEnv = {
    ...(options.env ?? process.env),
    IMPORT_PROF_OUT: outFile,
    IMPORT_PROF_INTERVAL: String(intervalUs),
  };
  if (options.stopAfterMs !== undefined && options.stopAfterMs > 0) {
    env.IMPORT_PROF_STOP_AFTER = String(options.stopAfterMs);
  }

  const nodeArgs = [...(options.nodeArgs ?? []), "--import", preloadUrl, scriptPath, ...args];
  const outerStart = performance.now();
  let interrupted = false;
  const ignoreSigint = () => {
    interrupted = true;
  };
  process.on("SIGINT", ignoreSigint);
  let child: SpawnSyncReturns<string>;
  try {
    child = spawnSync(process.execPath, nodeArgs, {
      cwd,
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
      stdio: ["inherit", "pipe", "pipe"],
      env,
    });
  } finally {
    process.off("SIGINT", ignoreSigint);
  }
  const outerWallMs = performance.now() - outerStart;

  let rawProfile: RawProfilePayload | null = null;
  try {
    if (fs.existsSync(outFile)) {
      rawProfile = JSON.parse(fs.readFileSync(outFile, "utf8")) as RawProfilePayload;
    }
  } finally {
    try {
      fs.rmSync(outFile, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }

  const exitCode = child.status ?? 1;
  const stdout = child.stdout ?? "";
  let stderr = child.stderr ?? "";
  if (child.error) {
    stderr += `import-prof: failed to run target script: ${child.error.message}\n`;
  } else if (child.status === null && child.signal) {
    stderr += `import-prof: target script terminated by signal ${child.signal}\n`;
  }

  if (exitCode !== 0 || !rawProfile) {
    return { result: { exitCode, stdout, stderr, report: null }, interrupted };
  }

  if (!rawProfile.wallMs) {
    rawProfile.wallMs = outerWallMs;
  }
  if (!rawProfile.entryUrl) {
    rawProfile.entryUrl = pathToFileURL(path.resolve(cwd, scriptPath)).href;
  }

  const report = aggregateReport(rawProfile, cwd);
  return { result: { exitCode: 0, stdout, stderr, report }, interrupted };
}

/**
 * Spawn a target Node.js script with import-prof preload instrumentation
 * and return the aggregated startup profile.
 */
export function profileScript(
  scriptPath: string,
  args: string[] = [],
  options: ProfileOptions = {},
): ProfileRunResult {
  const runs = Math.max(1, Math.floor(options.runs ?? 1));
  if (runs === 1) {
    return runOnce(scriptPath, args, options).result;
  }

  const reports: ProfileReport[] = [];
  let lastResult: ProfileRunResult | null = null;
  for (let i = 0; i < runs; i++) {
    const { result, interrupted } = runOnce(scriptPath, args, options);
    if (result.exitCode !== 0 || !result.report) {
      return result;
    }
    reports.push(result.report);
    lastResult = result;
    if (interrupted) {
      break;
    }
  }

  return {
    exitCode: 0,
    stdout: lastResult?.stdout ?? "",
    stderr: lastResult?.stderr ?? "",
    report: mergeReports(reports),
  };
}
