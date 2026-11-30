import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  CpuProfile,
  CpuProfileNode,
  DiffReport,
  ImportEdge,
  ModuleMetrics,
  PackageDiff,
  PackageMetrics,
  ProfileReport,
  RawProfilePayload,
} from "./types.js";

export interface ParsedCpuProfile {
  byUrl: Map<string, { selfMs: number; totalMs: number }>;
  byPackageTotalMs: Map<string, number>;
  gcMs: number;
  programMs: number;
  idleMs: number;
  builtinMs: number;
  profilerOverheadMs: number;
  totalSampledMs: number;
}

/**
 * Normalize a raw module URL or filesystem path into a canonical URL string.
 */
export function normalizeUrl(url: string): string {
  if (!url || typeof url !== "string") return "";
  if (url.startsWith("file://") || url.startsWith("node:")) return url;
  if (path.isAbsolute(url)) return pathToFileURL(url).href;
  return url;
}

export function isBuiltinUrl(url: string): boolean {
  return url.startsWith("node:");
}

export function isInternalBuiltin(url: string): boolean {
  return url.startsWith("node:internal/");
}

export function isProfilerOverheadUrl(url: string, preloadDirUrl?: string): boolean {
  if (
    url === "node:inspector" ||
    url === "node:inspector/promises" ||
    url.startsWith("node:internal/inspector")
  ) {
    return true;
  }
  if (preloadDirUrl && url.startsWith(preloadDirUrl)) {
    return true;
  }
  return false;
}

/**
 * Extract the npm package name (including @scope/name), "node:<builtin>", or "(app)"
 * from a module URL.
 */
export function extractPackageName(url: string, _cwd?: string): string {
  if (!url || typeof url !== "string") return "(unknown)";
  if (url.startsWith("node:")) return url;

  let fsPath = url;
  if (url.startsWith("file://")) {
    try {
      fsPath = fileURLToPath(url);
    } catch {
      fsPath = url.slice("file://".length);
    }
  }

  const normalized = fsPath.replaceAll("\\", "/");
  const marker = "/node_modules/";
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) {
    return "(app)";
  }

  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split("/").filter(Boolean);
  const first = parts[0];
  if (!first) return "(app)";

  if (first.startsWith("@") && parts[1]) {
    return `${first}/${parts[1]}`;
  }
  return first;
}

/**
 * Parse a V8 CPUProfile object into per-URL self and inclusive CPU times (ms),
 * separating GC, idle, program, and profiler self-overhead.
 */
export function parseCpuProfile(
  profile: CpuProfile | null | undefined,
  preloadDirUrl?: string,
): ParsedCpuProfile {
  const byUrl = new Map<string, { selfMs: number; totalMs: number }>();
  const byPackageTotalMs = new Map<string, number>();
  let gcMs = 0;
  let programMs = 0;
  let idleMs = 0;
  let builtinMs = 0;
  let profilerOverheadMs = 0;
  let totalSampledMs = 0;

  if (!profile || !Array.isArray(profile.nodes) || !Array.isArray(profile.samples)) {
    return {
      byUrl,
      byPackageTotalMs,
      gcMs,
      programMs,
      idleMs,
      builtinMs,
      profilerOverheadMs,
      totalSampledMs,
    };
  }

  const nodeById = new Map<number, CpuProfileNode>();
  const parentById = new Map<number, number>();
  for (const node of profile.nodes) {
    nodeById.set(node.id, node);
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        parentById.set(childId, node.id);
      }
    }
  }

  const ensureUrl = (url: string) => {
    let entry = byUrl.get(url);
    if (!entry) {
      entry = { selfMs: 0, totalMs: 0 };
      byUrl.set(url, entry);
    }
    return entry;
  };

  for (let i = 0; i < profile.samples.length; i++) {
    const sampleId = profile.samples[i];
    if (sampleId === undefined) continue;
    const deltaMs = (profile.timeDeltas?.[i] ?? 0) / 1000;
    if (deltaMs <= 0) continue;

    totalSampledMs += deltaMs;

    const topNode = nodeById.get(sampleId);
    const topFrame = topNode?.callFrame;
    const fnName = topFrame?.functionName ?? "";
    const topRawUrl = topFrame?.url ?? "";

    if (fnName === "(garbage collector)") {
      gcMs += deltaMs;
    } else if (fnName === "(program)") {
      programMs += deltaMs;
    } else if (fnName === "(idle)") {
      idleMs += deltaMs;
    } else if (topRawUrl) {
      const topUrl = normalizeUrl(topRawUrl);
      if (topUrl) {
        if (isProfilerOverheadUrl(topUrl, preloadDirUrl)) {
          profilerOverheadMs += deltaMs;
        } else {
          ensureUrl(topUrl).selfMs += deltaMs;
          if (isBuiltinUrl(topUrl)) {
            builtinMs += deltaMs;
          }
        }
      }
    }

    const seenUrls = new Set<string>();
    const seenPackages = new Set<string>();
    let curId: number | undefined = sampleId;
    while (curId !== undefined) {
      const node = nodeById.get(curId);
      const rawUrl = node?.callFrame?.url;
      if (rawUrl) {
        const norm = normalizeUrl(rawUrl);
        if (norm && !isProfilerOverheadUrl(norm, preloadDirUrl)) {
          if (!seenUrls.has(norm)) {
            seenUrls.add(norm);
            ensureUrl(norm).totalMs += deltaMs;
          }
          if (norm.startsWith("file://") || norm.startsWith("node:")) {
            const pkg = extractPackageName(norm);
            if (!seenPackages.has(pkg)) {
              seenPackages.add(pkg);
              byPackageTotalMs.set(pkg, (byPackageTotalMs.get(pkg) ?? 0) + deltaMs);
            }
          }
        }
      }
      curId = parentById.get(curId);
    }
  }

  return {
    byUrl,
    byPackageTotalMs,
    gcMs,
    programMs,
    idleMs,
    builtinMs,
    profilerOverheadMs,
    totalSampledMs,
  };
}

/**
 * Aggregate raw preload measurements + V8 CPU profile into a structured report.
 */
export function aggregateReport(rawProfile: RawProfilePayload, cwd = process.cwd()): ProfileReport {
  const preloadDirUrl = rawProfile.preloadDirUrl;
  const rawModules = Array.isArray(rawProfile.modules) ? rawProfile.modules : [];
  const rawEdges = Array.isArray(rawProfile.edges) ? rawProfile.edges : [];
  const rawCjs = Array.isArray(rawProfile.cjsExact) ? rawProfile.cjsExact : [];
  const cpu = parseCpuProfile(rawProfile.cpuProfile, preloadDirUrl);

  const cjsByUrl = new Map<string, { selfMs: number; totalMs: number; count: number }>();
  for (const item of rawCjs) {
    const url = normalizeUrl(item.url);
    if (!url || isProfilerOverheadUrl(url, preloadDirUrl)) continue;
    cjsByUrl.set(url, {
      selfMs: item.selfMs ?? 0,
      totalMs: item.totalMs ?? 0,
      count: item.count ?? 0,
    });
  }

  const moduleMap = new Map<string, ModuleMetrics>();
  const ensureModule = (url: string): ModuleMetrics => {
    let mod = moduleMap.get(url);
    if (!mod) {
      mod = {
        url,
        packageName: extractPackageName(url, cwd),
        format: url.startsWith("node:") ? "builtin" : "unknown",
        resolveMs: 0,
        loadMs: 0,
        evalSelfMs: 0,
        evalTotalMs: 0,
        cjsSelfMs: 0,
        cjsTotalMs: 0,
        bytes: 0,
        totalCostMs: 0,
      };
      moduleMap.set(url, mod);
    }
    return mod;
  };

  for (const m of rawModules) {
    const url = normalizeUrl(m.url);
    if (!url || isProfilerOverheadUrl(url, preloadDirUrl)) continue;
    const mod = ensureModule(url);
    if (m.format && m.format !== "unknown") mod.format = m.format;
    mod.resolveMs += m.resolveMs ?? 0;
    mod.loadMs += m.loadMs ?? 0;
    mod.bytes = Math.max(mod.bytes, m.bytes ?? 0);
  }

  for (const [url, cjs] of cjsByUrl.entries()) {
    const mod = ensureModule(url);
    if (mod.format === "unknown") mod.format = "commonjs";
    mod.cjsSelfMs += cjs.selfMs;
    mod.cjsTotalMs += cjs.totalMs;
  }

  for (const [url, cpuEntry] of cpu.byUrl.entries()) {
    if (!moduleMap.has(url) && !url.startsWith("file://") && !url.startsWith("node:")) {
      continue;
    }
    const mod = ensureModule(url);
    mod.evalSelfMs += cpuEntry.selfMs;
    mod.evalTotalMs += cpuEntry.totalMs;
  }

  let esmCount = 0;
  let cjsCount = 0;
  let jsonCount = 0;
  let builtinCount = 0;
  let otherCount = 0;
  let totalResolveMs = 0;
  let totalLoadMs = 0;
  let totalEvalCpuMs = 0;
  let builtinEvalCpuMs = 0;

  const modules: ModuleMetrics[] = [];
  for (const mod of moduleMap.values()) {
    mod.totalCostMs = mod.resolveMs + mod.loadMs + mod.evalSelfMs;
    totalResolveMs += mod.resolveMs;
    totalLoadMs += mod.loadMs;
    if (isBuiltinUrl(mod.url)) {
      builtinEvalCpuMs += mod.evalSelfMs;
    } else {
      totalEvalCpuMs += mod.evalSelfMs;
    }

    if (mod.format === "module" || mod.format === "module-typescript") esmCount++;
    else if (mod.format === "commonjs" || mod.format === "commonjs-typescript") cjsCount++;
    else if (mod.format === "json") jsonCount++;
    else if (mod.format === "builtin" || mod.url.startsWith("node:")) builtinCount++;
    else otherCount++;

    modules.push(mod);
  }

  modules.sort((a, b) => b.totalCostMs - a.totalCostMs);

  const packageMap = new Map<string, Omit<PackageMetrics, "formats"> & { formats: Set<string> }>();
  for (const mod of modules) {
    let pkg = packageMap.get(mod.packageName);
    if (!pkg) {
      pkg = {
        name: mod.packageName,
        files: 0,
        formats: new Set<string>(),
        resolveMs: 0,
        loadMs: 0,
        evalSelfMs: 0,
        evalTotalMs: 0,
        cjsSelfMs: 0,
        cjsTotalMs: 0,
        bytes: 0,
        totalCostMs: 0,
      };
      packageMap.set(mod.packageName, pkg);
    }
    pkg.files += 1;
    if (mod.format && mod.format !== "unknown") pkg.formats.add(mod.format);
    pkg.resolveMs += mod.resolveMs;
    pkg.loadMs += mod.loadMs;
    pkg.evalSelfMs += mod.evalSelfMs;
    pkg.evalTotalMs = Math.max(pkg.evalTotalMs, mod.evalTotalMs);
    pkg.cjsSelfMs += mod.cjsSelfMs;
    pkg.cjsTotalMs = Math.max(pkg.cjsTotalMs, mod.cjsTotalMs);
    pkg.bytes += mod.bytes;
    pkg.totalCostMs += mod.totalCostMs;
  }

  const packages: PackageMetrics[] = Array.from(packageMap.values())
    .map((pkg) => ({
      ...pkg,
      evalTotalMs: cpu.byPackageTotalMs.get(pkg.name) ?? pkg.evalTotalMs,
      formats: Array.from(pkg.formats).sort(),
    }))
    .sort((a, b) => b.totalCostMs - a.totalCostMs);

  const edgeKeys = new Set<string>();
  const edges = rawEdges
    .map((e) => ({
      from: normalizeUrl(e.from),
      to: normalizeUrl(e.to),
    }))
    .filter((e) => {
      if (
        !e.from ||
        !e.to ||
        e.from === e.to ||
        isProfilerOverheadUrl(e.from, preloadDirUrl) ||
        isProfilerOverheadUrl(e.to, preloadDirUrl)
      ) {
        return false;
      }
      const key = `${e.from}\0${e.to}`;
      if (edgeKeys.has(key)) return false;
      edgeKeys.add(key);
      return true;
    });

  return {
    ...(rawProfile.entryUrl ? { entryUrl: rawProfile.entryUrl } : {}),
    summary: {
      wallMs: rawProfile.wallMs ?? 0,
      moduleCount: modules.length,
      esmCount,
      cjsCount,
      jsonCount,
      builtinCount,
      otherCount,
      resolveMs: totalResolveMs,
      loadMs: totalLoadMs,
      evalCpuMs: totalEvalCpuMs,
      builtinEvalCpuMs,
      gcMs: cpu.gcMs,
      profilerOverheadMs: cpu.profilerOverheadMs,
    },
    packages,
    modules,
    edges,
  };
}

/**
 * Compare a current profile report against a saved baseline report.
 */
export function diffReports(baseline: ProfileReport, current: ProfileReport): DiffReport {
  const basePkgs = new Map(baseline.packages.map((p) => [p.name, p]));
  const currPkgs = new Map(current.packages.map((p) => [p.name, p]));
  const allNames = new Set([...basePkgs.keys(), ...currPkgs.keys()]);

  const packages: PackageDiff[] = [];
  for (const name of allNames) {
    const b = basePkgs.get(name);
    const c = currPkgs.get(name);
    const baselineMs = b?.totalCostMs ?? 0;
    const currentMs = c?.totalCostMs ?? 0;
    const deltaMs = currentMs - baselineMs;
    const status =
      !b && c ? "added" : b && !c ? "removed" : Math.abs(deltaMs) < 0.01 ? "unchanged" : "changed";
    const deltaPct = baselineMs > 0 ? (deltaMs / baselineMs) * 100 : null;

    packages.push({
      name,
      status,
      baselineMs,
      currentMs,
      deltaMs,
      deltaPct,
    });
  }

  packages.sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs));

  return {
    baselineWallMs: baseline.summary.wallMs,
    currentWallMs: current.summary.wallMs,
    wallDeltaMs: current.summary.wallMs - baseline.summary.wallMs,
    resolveDeltaMs: current.summary.resolveMs - baseline.summary.resolveMs,
    loadDeltaMs: current.summary.loadMs - baseline.summary.loadMs,
    evalCpuDeltaMs: current.summary.evalCpuMs - baseline.summary.evalCpuMs,
    packages,
  };
}

/**
 * Average multiple profile reports into a single report with summary.runs set.
 */
export function mergeReports(reports: ProfileReport[]): ProfileReport {
  if (reports.length === 0) {
    throw new Error("mergeReports requires at least one report");
  }
  if (reports.length === 1) {
    return reports[0] as ProfileReport;
  }

  const n = reports.length;
  const modMap = new Map<string, ModuleMetrics>();

  for (const report of reports) {
    for (const m of report.modules) {
      let agg = modMap.get(m.url);
      if (!agg) {
        agg = {
          url: m.url,
          packageName: m.packageName,
          format: m.format,
          resolveMs: 0,
          loadMs: 0,
          evalSelfMs: 0,
          evalTotalMs: 0,
          cjsSelfMs: 0,
          cjsTotalMs: 0,
          bytes: 0,
          totalCostMs: 0,
        };
        modMap.set(m.url, agg);
      }
      if (agg.format === "unknown" && m.format && m.format !== "unknown") {
        agg.format = m.format;
      }
      agg.resolveMs += m.resolveMs;
      agg.loadMs += m.loadMs;
      agg.evalSelfMs += m.evalSelfMs;
      agg.evalTotalMs += m.evalTotalMs;
      agg.cjsSelfMs += m.cjsSelfMs;
      agg.cjsTotalMs += m.cjsTotalMs;
      agg.bytes = Math.max(agg.bytes, m.bytes);
    }
  }

  let esmCount = 0;
  let cjsCount = 0;
  let jsonCount = 0;
  let builtinCount = 0;
  let otherCount = 0;
  let totalResolveMs = 0;
  let totalLoadMs = 0;
  let totalEvalCpuMs = 0;
  let builtinEvalCpuMs = 0;

  const modules: ModuleMetrics[] = [];
  for (const mod of modMap.values()) {
    mod.resolveMs /= n;
    mod.loadMs /= n;
    mod.evalSelfMs /= n;
    mod.evalTotalMs /= n;
    mod.cjsSelfMs /= n;
    mod.cjsTotalMs /= n;
    mod.totalCostMs = mod.resolveMs + mod.loadMs + mod.evalSelfMs;

    totalResolveMs += mod.resolveMs;
    totalLoadMs += mod.loadMs;
    if (isBuiltinUrl(mod.url)) {
      builtinEvalCpuMs += mod.evalSelfMs;
    } else {
      totalEvalCpuMs += mod.evalSelfMs;
    }

    if (mod.format === "module" || mod.format === "module-typescript") esmCount++;
    else if (mod.format === "commonjs" || mod.format === "commonjs-typescript") cjsCount++;
    else if (mod.format === "json") jsonCount++;
    else if (mod.format === "builtin" || mod.url.startsWith("node:")) builtinCount++;
    else otherCount++;

    modules.push(mod);
  }
  modules.sort((a, b) => b.totalCostMs - a.totalCostMs);

  const pkgEvalTotalSum = new Map<string, number>();
  const pkgCjsTotalSum = new Map<string, number>();
  for (const report of reports) {
    for (const p of report.packages) {
      pkgEvalTotalSum.set(p.name, (pkgEvalTotalSum.get(p.name) ?? 0) + p.evalTotalMs);
      pkgCjsTotalSum.set(p.name, (pkgCjsTotalSum.get(p.name) ?? 0) + p.cjsTotalMs);
    }
  }

  const pkgMap = new Map<string, Omit<PackageMetrics, "formats"> & { formats: Set<string> }>();
  for (const mod of modules) {
    let pkg = pkgMap.get(mod.packageName);
    if (!pkg) {
      pkg = {
        name: mod.packageName,
        files: 0,
        formats: new Set<string>(),
        resolveMs: 0,
        loadMs: 0,
        evalSelfMs: 0,
        evalTotalMs: (pkgEvalTotalSum.get(mod.packageName) ?? 0) / n,
        cjsSelfMs: 0,
        cjsTotalMs: (pkgCjsTotalSum.get(mod.packageName) ?? 0) / n,
        bytes: 0,
        totalCostMs: 0,
      };
      pkgMap.set(mod.packageName, pkg);
    }
    pkg.files += 1;
    if (mod.format && mod.format !== "unknown") pkg.formats.add(mod.format);
    pkg.resolveMs += mod.resolveMs;
    pkg.loadMs += mod.loadMs;
    pkg.evalSelfMs += mod.evalSelfMs;
    pkg.cjsSelfMs += mod.cjsSelfMs;
    pkg.bytes += mod.bytes;
    pkg.totalCostMs += mod.totalCostMs;
  }

  const packages: PackageMetrics[] = Array.from(pkgMap.values())
    .map((pkg) => ({
      ...pkg,
      formats: Array.from(pkg.formats).sort(),
    }))
    .sort((a, b) => b.totalCostMs - a.totalCostMs);

  const edgeKeys = new Set<string>();
  const edges: ImportEdge[] = [];
  for (const report of reports) {
    for (const e of report.edges) {
      const key = `${e.from}\0${e.to}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push(e);
      }
    }
  }

  const wallMs = reports.reduce((acc, r) => acc + r.summary.wallMs, 0) / n;
  const gcMs = reports.reduce((acc, r) => acc + r.summary.gcMs, 0) / n;
  const profilerOverheadMs = reports.reduce((acc, r) => acc + r.summary.profilerOverheadMs, 0) / n;

  const entryUrl = reports.find((r) => r.entryUrl)?.entryUrl;

  return {
    ...(entryUrl ? { entryUrl } : {}),
    summary: {
      runs: n,
      wallMs,
      moduleCount: modules.length,
      esmCount,
      cjsCount,
      jsonCount,
      builtinCount,
      otherCount,
      resolveMs: totalResolveMs,
      loadMs: totalLoadMs,
      evalCpuMs: totalEvalCpuMs,
      builtinEvalCpuMs,
      gcMs,
      profilerOverheadMs,
    },
    packages,
    modules,
    edges,
  };
}
