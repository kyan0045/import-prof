import fs from "node:fs";
import inspector from "node:inspector";
import Module, { registerHooks } from "node:module";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import type {
  CpuProfile,
  ImportEdge,
  RawCjsEntry,
  RawModuleEntry,
  RawProfilePayload,
} from "./types.js";

interface ModuleInternal {
  _load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
  _resolveFilename: (...args: unknown[]) => string;
}

interface CjsStackFrame {
  url: string | null;
  start: number;
  childMs: number;
}

const startTime = performance.now();
const selfDirUrl = new URL("./", import.meta.url).href;
const outFile = process.env.IMPORT_PROF_OUT;
const samplingInterval = Number(process.env.IMPORT_PROF_INTERVAL) || 100;
const stopAfterMs = Number(process.env.IMPORT_PROF_STOP_AFTER) || 0;
Reflect.deleteProperty(process.env, "IMPORT_PROF_OUT");
Reflect.deleteProperty(process.env, "IMPORT_PROF_INTERVAL");
Reflect.deleteProperty(process.env, "IMPORT_PROF_STOP_AFTER");

const session = new inspector.Session();
session.connect();
session.post("Profiler.enable");
session.post("Profiler.setSamplingInterval", { interval: samplingInterval });
session.post("Profiler.start");

const modulesMap = new Map<string, RawModuleEntry>();
const edgeSet = new Set<string>();
const edges: ImportEdge[] = [];
const cjsExactMap = new Map<string, RawCjsEntry>();
const cjsStack: CjsStackFrame[] = [];

function isSelfUrl(url: string | null | undefined): boolean {
  return Boolean(url?.startsWith(selfDirUrl));
}

function normalizeCjsFilename(filename: string): string {
  if (Module.isBuiltin(filename)) {
    return filename.startsWith("node:") ? filename : `node:${filename}`;
  }
  return pathToFileURL(filename).href;
}

function getOrCreateModule(url: string): RawModuleEntry {
  let entry = modulesMap.get(url);
  if (!entry) {
    entry = {
      url,
      format: url.startsWith("node:") ? "builtin" : "unknown",
      resolveMs: 0,
      loadMs: 0,
      bytes: 0,
    };
    modulesMap.set(url, entry);
  }
  return entry;
}

function addEdge(from: string | undefined, to: string | undefined): void {
  if (!from || !to || from === to || isSelfUrl(from) || isSelfUrl(to)) return;
  const key = `${from}\0${to}`;
  if (!edgeSet.has(key)) {
    edgeSet.add(key);
    edges.push({ from, to });
  }
}

function recordCjs(url: string, selfMs: number, totalMs: number): void {
  let entry = cjsExactMap.get(url);
  if (!entry) {
    entry = { url, selfMs: 0, totalMs: 0, count: 0 };
    cjsExactMap.set(url, entry);
  }
  entry.selfMs += selfMs;
  entry.totalMs += totalMs;
  entry.count += 1;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const t0 = performance.now();
    const result = nextResolve(specifier, context);
    const dt = performance.now() - t0;

    if (result?.url && !isSelfUrl(result.url)) {
      const entry = getOrCreateModule(result.url);
      entry.resolveMs += dt;
      if (result.format) entry.format = result.format;
      if (context?.parentURL) {
        addEdge(context.parentURL, result.url);
      }
    }
    return result;
  },

  load(url, context, nextLoad) {
    const t0 = performance.now();
    const result = nextLoad(url, context);
    const dt = performance.now() - t0;

    if (url && !isSelfUrl(url)) {
      const entry = getOrCreateModule(url);
      entry.loadMs += dt;
      if (result?.format) entry.format = result.format;
      if (result?.source != null) {
        if (typeof result.source === "string") {
          entry.bytes = Math.max(entry.bytes, Buffer.byteLength(result.source));
        } else if (typeof result.source.byteLength === "number") {
          entry.bytes = Math.max(entry.bytes, result.source.byteLength);
        }
      }
    }
    return result;
  },
});

const moduleInternal = Module as unknown as ModuleInternal;
const originalCjsLoad = moduleInternal._load;
const originalResolveFilename = moduleInternal._resolveFilename;

let resolveDepth = 0;

moduleInternal._resolveFilename = function profiledResolveFilename(...args: unknown[]): string {
  resolveDepth += 1;
  try {
    const filename = originalResolveFilename.apply(this, args);
    const topFrame = cjsStack.at(-1);
    if (resolveDepth === 1 && topFrame && topFrame.url === null && typeof filename === "string") {
      try {
        topFrame.url = normalizeCjsFilename(filename);
      } catch {
        // Ignore invalid filenames.
      }
    }
    return filename;
  } finally {
    resolveDepth -= 1;
  }
};

moduleInternal._load = function profiledLoad(
  request: string,
  parent: NodeModule | null,
  isMain: boolean,
): unknown {
  let initialUrl: string | null = null;
  if (typeof request === "string" && Module.isBuiltin(request)) {
    initialUrl = normalizeCjsFilename(request);
  }

  const frame: CjsStackFrame = { url: initialUrl, start: performance.now(), childMs: 0 };
  cjsStack.push(frame);
  try {
    return originalCjsLoad.call(this, request, parent, isMain);
  } finally {
    cjsStack.pop();
    const totalMs = performance.now() - frame.start;
    const selfMs = Math.max(0, totalMs - frame.childMs);
    const parentFrame = cjsStack.at(-1);
    if (parentFrame) {
      parentFrame.childMs += totalMs;
    }
    if (frame.url && !isSelfUrl(frame.url)) {
      if (parent?.filename) {
        try {
          addEdge(normalizeCjsFilename(parent.filename), frame.url);
        } catch {
          // Ignore invalid parent filenames.
        }
      }
      recordCjs(frame.url, selfMs, totalMs);
    }
  }
};

let flushed = false;

function flushProfile(): void {
  if (flushed) return;
  flushed = true;

  const wallMs = performance.now() - startTime;
  let cpuProfile: CpuProfile | null = null;
  try {
    session.post("Profiler.stop", (err, res) => {
      if (!err && res && "profile" in res) {
        cpuProfile = res.profile as CpuProfile;
      }
    });
    session.disconnect();
  } catch {
    // Ignore shutdown errors if inspector was already closed.
  }

  if (outFile) {
    const payload: RawProfilePayload = {
      wallMs,
      preloadDirUrl: selfDirUrl,
      modules: Array.from(modulesMap.values()),
      edges,
      cjsExact: Array.from(cjsExactMap.values()),
      cpuProfile,
    };
    fs.writeFileSync(outFile, JSON.stringify(payload));
  }
}

process.on("exit", flushProfile);

function handleSignal(signal: NodeJS.Signals): void {
  flushProfile();
  if (process.listenerCount(signal) <= 1) {
    process.exit(0);
  }
}

process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

if (stopAfterMs > 0) {
  const stopTimer = setTimeout(() => {
    flushProfile();
    process.exit(0);
  }, stopAfterMs);
  stopTimer.unref();
}
