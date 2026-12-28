// extensions/fast-search/index.ts
// Native Win11 x64 read-only fast code search & file finder for Pi 1.10+
// - Pure Node.js traversal on a worker thread: no shell quoting issues, never blocks the session service, always stoppable
// - Read-only parallel tools ("grep", "find_files") exempt from permission-mode confirmation prompts
// - Whatever a search leaves out is stated in its answer

import * as fs from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { normalizePattern, pathMatcher } from "./glob.ts";
import { resolveToolPath } from "./toolPath.ts";

export { globToRegExp } from "./glob.ts";

const TIMEOUT_MS = 20_000;
const SKIP_NOTE =
  "Skips .git and node_modules, linked folders, and usually generated folders (dist, build, out, target, Saved, Intermediate, Binaries, coverage, .cache, venv …) unless path or the pattern names them; the answer says what was skipped.";

type SkipKind = "dirs" | "large" | "links" | "unreadable";
interface WorkerResult {
  matches: string[];
  timedOut: boolean;
  filesSearched?: number;
  truncated?: boolean;
  total?: number;
  files?: string[];
  skipped?: Record<SkipKind, string[]>;
  skippedCounts?: Record<SkipKind, number>;
}

function resolveSearchRoot(cwd: string, rel?: string): string {
  const base = path.resolve(cwd);
  if (!rel || rel.trim() === "" || rel.trim() === ".") return base;
  const candidate = resolveToolPath(rel.trim(), base);
  const relBack = path.relative(base, candidate);
  if (relBack === ".." || relBack.startsWith(`..${path.sep}`) || path.isAbsolute(relBack)) {
    throw new Error(`搜索路径超出工作区根目录：${rel}`);
  }
  return candidate;
}

/** Runs one search on its own thread. A timeout returns what was found so far; an abort rejects. */
function search(job: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("搜索已取消。"));
    const worker = new Worker(new URL("./searchWorker.mjs", import.meta.url), { workerData: job, execArgv: [] });
    const matches: string[] = [];
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      settle();
    };
    const onAbort = () => finish(() => reject(new Error("搜索已取消。")));
    const timer = setTimeout(() => finish(() => resolve({ matches, timedOut: true })), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (event: { type: string; lines?: string[] } & Partial<WorkerResult>) => {
      if (event.type === "matches") matches.push(...(event.lines ?? []));
      else finish(() => resolve({ ...event, matches, timedOut: false }));
    });
    worker.on("error", (error) => finish(() => reject(error)));
    worker.on("exit", () => finish(() => reject(new Error("搜索线程意外退出。"))));
  });
}

/** One line per kind of thing the search left out. */
function skipNotes(result: WorkerResult): string[] {
  const { skipped, skippedCounts } = result;
  if (!skipped || !skippedCounts) return [];
  const list = (kind: SkipKind) => `${skipped[kind].join("、")}${skippedCounts[kind] > skipped[kind].length ? ` 等 ${skippedCounts[kind]} 个` : ""}`;
  return [
    ...(skippedCounts.dirs > 0 ? [`没有搜索这些目录：${list("dirs")}（要搜就用 path 指定）`] : []),
    ...(skippedCounts.large > 0 ? [`没有搜索过大的文件：${list("large")}（要搜就用 path 指定单个文件，上限 100 MB）`] : []),
    ...(skippedCounts.links > 0 ? [`没有进入链接：${list("links")}`] : []),
    ...(skippedCounts.unreadable > 0 ? [`读不了：${list("unreadable")}`] : []),
  ];
}

export default function fastSearchExtension(pi: ExtensionAPI, options: { timeoutMs?: number } = {}) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const timeoutNote = `搜索超过 ${Math.ceil(timeoutMs / 1000)} 秒，已停下，结果不完整。请用 path 或 glob 缩小范围，正则也写得简单些。`;
  const reply = (lines: string[], details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: lines.join("\n") }], details });

  pi.registerTool({
    name: "find_files",
    label: "Find Files",
    executionMode: "parallel",
    promptSnippet: "Fast cross-platform glob/name file finder (prefer over bash/powershell dir/find)",
    description:
      "Fast read-only file finder in the workspace, newest first. Matches glob patterns (*, **, ?, [ab], {a,b}; e.g. '**/*.{ts,tsx}', '*.md') or case-insensitive path substrings. " +
      `${SKIP_NOTE} Prefer this over bash/powershell find commands.`,
    parameters: Type.Object({
      pattern: Type.String({ description: "Glob pattern (e.g. '**/*.ts', 'RightPanel*') or substring to match relative path" }),
      path: Type.Optional(Type.String({ description: "Optional subdirectory relative to workspace root" })),
      maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 500, description: "Max files to return (default 100)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
      const root = resolveSearchRoot(ctx.cwd, params.path);
      if (!fs.existsSync(root)) return reply([`路径不存在：${params.path ?? "."}`], { count: 0 });
      const limit = Math.min(500, Math.max(1, params.maxResults ?? 100));
      const pattern = normalizePattern(params.pattern, ctx.cwd);
      const isGlob = /[*?]|\{[^}]*,/.test(pattern);
      const matcher = isGlob || pattern.includes("[") ? pathMatcher(pattern) : null;
      const result = await search({
        mode: "find", root, cwd: path.resolve(ctx.cwd), limit, patternText: pattern,
        ...(matcher ? { matcher: { source: matcher.source, flags: matcher.flags } } : {}),
        ...(isGlob ? {} : { needle: pattern.toLowerCase() }),
      }, timeoutMs, signal);
      if (result.timedOut) return reply([timeoutNote], { pattern, count: 0, truncated: true, timedOut: true });
      const files = result.files ?? [];
      const total = result.total ?? 0;
      const lines = files.length === 0 ? [`未找到匹配「${pattern}」的文件。`] : [...files];
      if (total > files.length) lines.push(`…（共 ${total} 个，按修改时间只显示最新的 ${files.length} 个）`);
      return reply([...lines, ...skipNotes(result)], { pattern, count: files.length, total, truncated: total > files.length });
    },
  });

  pi.registerTool({
    name: "grep",
    label: "Grep",
    executionMode: "parallel",
    promptSnippet: "Fast cross-platform text/regex content search across workspace files (prefer over bash grep/Select-String)",
    description:
      "Fast read-only text search across workspace files (UTF-8, UTF-16 with BOM, GBK). The pattern is literal text unless isRegex is true. " +
      `${SKIP_NOTE} Binary files are skipped, and so are files over 1 MB unless path names the file. ` +
      "Returns 'relative/path:line: content'. Prefer this over bash grep / PowerShell Select-String.",
    parameters: Type.Object({
      pattern: Type.String({ description: "Literal text, or a regular expression when isRegex is true" }),
      path: Type.Optional(Type.String({ description: "Optional file or subdirectory relative to workspace root" })),
      glob: Type.Optional(Type.String({ description: "Optional file glob filter, e.g. '*.{ts,tsx}' or 'src/**/*.ts'" })),
      ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default true)" })),
      isRegex: Type.Optional(Type.Boolean({ description: "Treat pattern as regular expression (default false)" })),
      maxResults: Type.Optional(Type.Number({ minimum: 1, maximum: 300, description: "Max matching lines (default 80)" })),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
      const root = resolveSearchRoot(ctx.cwd, params.path);
      if (!fs.existsSync(root)) return reply([`路径不存在：${params.path ?? "."}`], { count: 0 });
      const limit = Math.min(300, Math.max(1, params.maxResults ?? 80));
      const flags = params.ignoreCase !== false ? "i" : "";
      let regex: RegExp;
      try {
        regex = new RegExp(params.isRegex ? params.pattern : params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      } catch (err) {
        return reply([`无效的正则表达式：${err instanceof Error ? err.message : String(err)}`], { count: 0, error: true });
      }
      const glob = params.glob?.trim() ? normalizePattern(params.glob, ctx.cwd) : "";
      const matcher = glob ? pathMatcher(glob) : null;
      const result = await search({
        mode: "grep", root, cwd: path.resolve(ctx.cwd), limit, patternText: glob,
        regex: { source: regex.source, flags: regex.flags },
        ...(matcher ? { matcher: { source: matcher.source, flags: matcher.flags } } : {}),
      }, timeoutMs, signal);
      const { matches, filesSearched = 0, truncated = false, timedOut } = result;
      const lines = [...matches];
      if (timedOut) lines.push(timeoutNote);
      else if (matches.length === 0) {
        lines.push(
          filesSearched > 0 ? `未在 ${filesSearched} 个文件中找到「${params.pattern}」。`
            : glob ? `没有搜索任何文件：范围内没有符合「${glob}」的文本文件。`
              : "没有搜索任何文件：范围内没有可以搜索的文本文件。",
        );
        if (!params.isRegex && /\||\.\*|\\[bdswBDSW(.]|^\^|\$$/.test(params.pattern)) lines.push("这次是按普通文字搜索的；要当正则表达式用，请传 isRegex: true。");
      } else if (truncated) lines.push(`…（已达到上限 ${limit} 条匹配，可缩小搜索路径或文件范围继续筛选）`);
      return reply([...lines, ...skipNotes(result)], { pattern: params.pattern, count: matches.length, filesSearched, truncated: truncated || timedOut, timedOut });
    },
  });
}
