import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractPackageName, isBuiltinUrl } from "./aggregate.js";
import type { DiffFormatOptions, DiffReport, FormatOptions, ProfileReport } from "./types.js";

function fmtMs(ms: number): string {
  return `${ms.toFixed(2)}ms`;
}

function fmtSignedMs(ms: number): string {
  const sign = ms > 0 ? "+" : "";
  return `${sign}${ms.toFixed(2)}ms`;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function padRight(str: string, width: number): string {
  return str.length >= width ? str : str + " ".repeat(width - str.length);
}

function padLeft(str: string, width: number): string {
  return str.length >= width ? str : " ".repeat(width - str.length) + str;
}

function renderTable(
  headers: string[],
  alignments: ("left" | "right")[],
  rows: string[][],
): string[] {
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...rows.map((r) => (r[idx] ?? "").length)),
  );
  const renderRow = (cells: string[]) =>
    cells
      .map((cell, idx) => {
        const w = widths[idx] ?? 0;
        return alignments[idx] === "right" ? padLeft(cell, w) : padRight(cell, w);
      })
      .join("  ");

  const lines = [renderRow(headers), widths.map((w) => "-".repeat(w)).join("  ")];
  for (const row of rows) {
    lines.push(renderRow(row));
  }
  return lines;
}

function displayModulePath(url: string, pkgName: string, cwd?: string): string {
  if (url.startsWith("node:")) return url;
  let fsPath = url;
  if (url.startsWith("file://")) {
    try {
      fsPath = fileURLToPath(url);
    } catch {
      fsPath = url.slice("file://".length);
    }
  }
  const norm = fsPath.replaceAll("\\", "/");
  if (pkgName !== "(app)") {
    const marker = `/node_modules/${pkgName}/`;
    const idx = norm.lastIndexOf(marker);
    if (idx !== -1) {
      return norm.slice(idx + marker.length);
    }
  } else if (cwd) {
    const rel = path.relative(cwd, fsPath).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  return path.basename(norm);
}

/**
 * Format an aggregated startup profile report for terminal output.
 */
export function formatReport(report: ProfileReport, options: FormatOptions = {}): string {
  const top = options.top ?? 15;
  const showTree = Boolean(options.tree);
  const includeBuiltins = Boolean(options.builtins);
  const pkgFilter = options.pkg;
  const budget = options.budget;
  const { summary, packages, modules, edges } = report;

  const lines: string[] = [];
  const runsLabel = summary.runs && summary.runs > 1 ? ` (avg of ${summary.runs} runs)` : "";
  const otherLabel = summary.otherCount > 0 ? `, ${summary.otherCount} other` : "";
  lines.push(
    `Startup: ${fmtMs(summary.wallMs)} wall${runsLabel} | ${summary.moduleCount} modules (` +
      `${summary.esmCount} ESM, ${summary.cjsCount} CJS, ${summary.jsonCount} JSON, ${summary.builtinCount} built-in${otherLabel})`,
  );
  lines.push(
    `Breakdown: resolve ${fmtMs(summary.resolveMs)} | load I/O ${fmtMs(summary.loadMs)} | ` +
      `eval CPU ${fmtMs(summary.evalCpuMs)} | node internals ${fmtMs(summary.builtinEvalCpuMs)} | ` +
      `GC ${fmtMs(summary.gcMs)} | profiler ${fmtMs(summary.profilerOverheadMs)}`,
  );
  lines.push("");

  if (pkgFilter) {
    const matching = modules.filter((m) => m.packageName === pkgFilter);
    if (matching.length === 0) {
      lines.push(`No modules found for package "${pkgFilter}".`);
    } else {
      lines.push(`Files in ${pkgFilter} (${matching.length} total):`);
      const shown = matching.slice(0, top);
      const rows = shown.map((m) => [
        displayModulePath(m.url, pkgFilter, options.cwd),
        m.format,
        fmtMs(m.resolveMs),
        fmtMs(m.loadMs),
        fmtMs(m.evalSelfMs),
        fmtMs(m.totalCostMs),
        fmtBytes(m.bytes),
      ]);
      lines.push(
        ...renderTable(
          ["File", "Format", "Resolve", "Load", "Eval CPU", "Total", "Size"],
          ["left", "left", "right", "right", "right", "right", "right"],
          rows,
        ),
      );
      if (matching.length > top) {
        lines.push(`... and ${matching.length - top} more files`);
      }
    }
  } else {
    const visiblePackages = includeBuiltins
      ? packages
      : packages.filter((p) => !isBuiltinUrl(p.name));
    const hiddenBuiltinCount = packages.length - visiblePackages.length;
    const shown = visiblePackages.slice(0, top);

    const rows = shown.map((p) => [
      p.name,
      String(p.files),
      p.formats.join(",") || "-",
      fmtMs(p.resolveMs),
      fmtMs(p.loadMs),
      fmtMs(p.evalSelfMs),
      fmtMs(p.totalCostMs),
      fmtBytes(p.bytes),
    ]);

    lines.push(
      ...renderTable(
        ["Package", "Files", "Format", "Resolve", "Load", "Eval CPU", "Total", "Size"],
        ["left", "right", "left", "right", "right", "right", "right", "right"],
        rows,
      ),
    );

    if (visiblePackages.length > top) {
      lines.push(`... and ${visiblePackages.length - top} more packages`);
    }
    if (!includeBuiltins && hiddenBuiltinCount > 0) {
      lines.push(
        `(${hiddenBuiltinCount} Node built-in modules hidden; pass --builtins to include)`,
      );
    }
  }

  if (showTree) {
    lines.push("");
    lines.push("Package Import Tree (top chains):");
    const pkgCost = new Map(packages.map((p) => [p.name, p.totalCostMs]));
    const pkgAdj = new Map<string, Set<string>>();
    for (const e of edges) {
      const fromPkg = extractPackageName(e.from);
      const toPkg = extractPackageName(e.to);
      if (fromPkg === toPkg) continue;
      if (!includeBuiltins && isBuiltinUrl(toPkg)) continue;
      let set = pkgAdj.get(fromPkg);
      if (!set) {
        set = new Set<string>();
        pkgAdj.set(fromPkg, set);
      }
      set.add(toPkg);
    }

    const visited = new Set<string>();
    const walk = (
      pkgName: string,
      prefix: string,
      isLast: boolean,
      depth: number,
      ancestors: Set<string>,
    ): void => {
      const cost = pkgCost.get(pkgName) ?? 0;
      const connector = depth === 0 ? "" : isLast ? "└─ " : "├─ ";
      const hasChildren = (pkgAdj.get(pkgName)?.size ?? 0) > 0;
      if (ancestors.has(pkgName)) {
        lines.push(`${prefix}${connector}${pkgName} (${fmtMs(cost)}) (cycle)`);
        return;
      }
      const seenBefore = visited.has(pkgName);
      const suffix = seenBefore && hasChildren ? " (see above)" : "";
      lines.push(`${prefix}${connector}${pkgName} (${fmtMs(cost)})${suffix}`);
      if (depth >= 4 || seenBefore) return;
      visited.add(pkgName);

      const nextAncestors = new Set(ancestors);
      nextAncestors.add(pkgName);
      const children = Array.from(pkgAdj.get(pkgName) ?? [])
        .sort((a, b) => (pkgCost.get(b) ?? 0) - (pkgCost.get(a) ?? 0))
        .slice(0, top);
      const nextPrefix = depth === 0 ? "" : prefix + (isLast ? "   " : "│  ");
      children.forEach((child, idx) => {
        walk(child, nextPrefix, idx === children.length - 1, depth + 1, nextAncestors);
      });
    };

    const entryPkg = report.entryUrl ? extractPackageName(report.entryUrl) : undefined;
    const firstVisiblePkg = (
      includeBuiltins ? packages : packages.filter((p) => !isBuiltinUrl(p.name))
    )[0]?.name;
    const rootPkg =
      (entryPkg && (pkgAdj.has(entryPkg) || pkgCost.has(entryPkg)) ? entryPkg : undefined) ??
      (pkgAdj.has("(app)") ? "(app)" : firstVisiblePkg);
    if (rootPkg) {
      walk(rootPkg, "", true, 0, new Set());
    }
  }

  if (typeof budget === "number" && Number.isFinite(budget)) {
    lines.push("");
    if (summary.wallMs > budget) {
      lines.push(`BUDGET FAILED: ${fmtMs(summary.wallMs)} exceeded budget of ${fmtMs(budget)}`);
    } else {
      lines.push(`BUDGET PASSED: ${fmtMs(summary.wallMs)} <= ${fmtMs(budget)}`);
    }
  }

  return lines.join("\n");
}

/**
 * Format a baseline-vs-current diff report for terminal output.
 */
export function formatDiff(diff: DiffReport, options: DiffFormatOptions = {}): string {
  const top = options.top ?? 15;
  const includeBuiltins = Boolean(options.builtins);
  const maxRegression = options.maxRegression;

  const lines: string[] = [];
  lines.push(
    `Wall time: ${fmtMs(diff.baselineWallMs)} -> ${fmtMs(diff.currentWallMs)} (${fmtSignedMs(diff.wallDeltaMs)})`,
  );
  lines.push(
    `Phase deltas: resolve ${fmtSignedMs(diff.resolveDeltaMs)} | load I/O ${fmtSignedMs(diff.loadDeltaMs)} | eval CPU ${fmtSignedMs(diff.evalCpuDeltaMs)}`,
  );
  lines.push("");

  const visible = (
    includeBuiltins ? diff.packages : diff.packages.filter((p) => !isBuiltinUrl(p.name))
  ).slice(0, top);

  const rows = visible.map((p) => [
    p.name,
    p.status,
    fmtMs(p.baselineMs),
    fmtMs(p.currentMs),
    fmtSignedMs(p.deltaMs),
    p.deltaPct === null ? "n/a" : `${p.deltaPct > 0 ? "+" : ""}${p.deltaPct.toFixed(1)}%`,
  ]);

  lines.push(
    ...renderTable(
      ["Package", "Status", "Baseline", "Current", "Delta", "Change"],
      ["left", "left", "right", "right", "right", "right"],
      rows,
    ),
  );

  if (typeof maxRegression === "number" && Number.isFinite(maxRegression)) {
    lines.push("");
    if (diff.wallDeltaMs > maxRegression) {
      lines.push(
        `REGRESSION FAILED: ${fmtSignedMs(diff.wallDeltaMs)} exceeded max regression of ${fmtMs(maxRegression)}`,
      );
    } else {
      lines.push(`REGRESSION PASSED: ${fmtSignedMs(diff.wallDeltaMs)} <= ${fmtMs(maxRegression)}`);
    }
  }

  return lines.join("\n");
}
