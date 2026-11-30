export interface RawModuleEntry {
  url: string;
  format: string;
  resolveMs: number;
  loadMs: number;
  bytes: number;
}

export interface ImportEdge {
  from: string;
  to: string;
}

export interface RawCjsEntry {
  url: string;
  selfMs: number;
  totalMs: number;
  count: number;
}

export interface CpuProfileCallFrame {
  functionName?: string;
  url?: string;
}

export interface CpuProfileNode {
  id: number;
  callFrame?: CpuProfileCallFrame;
  children?: number[];
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  samples: number[];
  timeDeltas?: number[];
}

export interface RawProfilePayload {
  wallMs?: number;
  entryUrl?: string;
  preloadDirUrl?: string;
  modules?: RawModuleEntry[];
  edges?: ImportEdge[];
  cjsExact?: RawCjsEntry[];
  cpuProfile?: CpuProfile | null;
}

export interface ModuleMetrics {
  url: string;
  packageName: string;
  format: string;
  resolveMs: number;
  loadMs: number;
  evalSelfMs: number;
  evalTotalMs: number;
  cjsSelfMs: number;
  cjsTotalMs: number;
  bytes: number;
  totalCostMs: number;
}

export interface PackageMetrics {
  name: string;
  files: number;
  formats: string[];
  resolveMs: number;
  loadMs: number;
  evalSelfMs: number;
  evalTotalMs: number;
  cjsSelfMs: number;
  cjsTotalMs: number;
  bytes: number;
  totalCostMs: number;
}

export interface ReportSummary {
  runs?: number;
  wallMs: number;
  moduleCount: number;
  esmCount: number;
  cjsCount: number;
  jsonCount: number;
  builtinCount: number;
  otherCount: number;
  resolveMs: number;
  loadMs: number;
  evalCpuMs: number;
  builtinEvalCpuMs: number;
  gcMs: number;
  profilerOverheadMs: number;
}

export interface ProfileReport {
  entryUrl?: string;
  summary: ReportSummary;
  packages: PackageMetrics[];
  modules: ModuleMetrics[];
  edges: ImportEdge[];
}

export type PackageDiffStatus = "added" | "removed" | "changed" | "unchanged";

export interface PackageDiff {
  name: string;
  status: PackageDiffStatus;
  baselineMs: number;
  currentMs: number;
  deltaMs: number;
  deltaPct: number | null;
}

export interface DiffReport {
  baselineWallMs: number;
  currentWallMs: number;
  wallDeltaMs: number;
  resolveDeltaMs: number;
  loadDeltaMs: number;
  evalCpuDeltaMs: number;
  packages: PackageDiff[];
}

export interface ProfileOptions {
  intervalUs?: number;
  runs?: number;
  nodeArgs?: string[];
  stopAfterMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface ProfileRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  report: ProfileReport | null;
}

export interface FormatOptions {
  top?: number;
  tree?: boolean;
  builtins?: boolean;
  pkg?: string;
  budget?: number;
  cwd?: string;
}

export interface DiffFormatOptions {
  top?: number;
  builtins?: boolean;
  maxRegression?: number;
}
