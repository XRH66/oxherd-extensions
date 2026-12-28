// Walks the workspace and runs the regex on its own thread, so a slow search never holds up the session service
// and can be stopped at any moment. Plain JavaScript because worker threads load it directly.

import * as fs from "node:fs";
import * as path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

/** Never worth searching; listed in the tool descriptions. */
const ALWAYS_SKIPPED = new Set([".git", "node_modules"]);
/** Usually generated, but may hold what the user is after: skipped and reported. */
const USUALLY_GENERATED = new Set([
  "dist", "build", "out", ".next", ".nuxt", ".cache", ".turbo", "coverage", "__pycache__", ".venv", "venv", "target",
  "Binaries", "Intermediate", "Saved",
]);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_NAMED_FILE_BYTES = 100 * 1024 * 1024;
const MAX_LINE_LEN = 260;
const MAX_REPORTED = 5;

const { mode, root, cwd, limit, matcher, needle, regex, patternText = "" } = workerData;
const nameRegex = matcher ? new RegExp(matcher.source, matcher.flags) : null;
const lineRegex = regex ? new RegExp(regex.source, regex.flags) : null;
const wanted = new Set(patternText.toLowerCase().split("/"));

const skipped = { dirs: [], large: [], links: [], unreadable: [] };
const skippedCounts = { dirs: 0, large: 0, links: 0, unreadable: 0 };
function skip(kind, name) {
  skippedCounts[kind] += 1;
  if (skipped[kind].length < MAX_REPORTED) skipped[kind].push(name);
}

const posix = (from, to) => path.relative(from, to).replace(/\\/g, "/");

/** Patterns may be written relative to the workspace or to the searched folder. */
function nameMatches(abs, rel) {
  if (needle && rel.toLowerCase().includes(needle)) return true;
  if (!nameRegex) return !needle;
  return nameRegex.test(rel) || (root !== cwd && nameRegex.test(posix(root, abs)));
}

/** Calls onFile for every regular file until it returns false. */
function walk(onFile) {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skip("unreadable", posix(cwd, dir));
      continue;
    }
    const folders = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const named = wanted.has(entry.name.toLowerCase());
        if (!named && ALWAYS_SKIPPED.has(entry.name)) continue;
        if (!named && USUALLY_GENERATED.has(entry.name)) skip("dirs", `${posix(cwd, full)}/`);
        else folders.push(full);
      } else if (entry.isSymbolicLink()) skip("links", posix(cwd, full));
      else if (entry.isFile() && onFile(full, posix(cwd, full)) === false) return;
    }
    stack.push(...folders.reverse());
  }
}

/** Large programs, archives and images are not worth a mention; large logs are. */
function looksBinary(abs) {
  const head = Buffer.alloc(4096);
  const fd = fs.openSync(abs, "r");
  try {
    return decode(head.subarray(0, fs.readSync(fd, head))) === null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Text of a UTF-8, UTF-16 (with BOM) or GBK file; null for binary files. */
function decode(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf);
  if (buf.subarray(0, 4096).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: true }).decode(buf);
    } catch {
      return buf.toString("utf8");
    }
  }
}

function clip(line, index) {
  const text = line.trimEnd();
  if (text.length <= MAX_LINE_LEN) return text;
  const start = index > MAX_LINE_LEN - 60 ? index - 60 : 0;
  return `${start > 0 ? "…" : ""}${text.slice(start, start + MAX_LINE_LEN)}${start + MAX_LINE_LEN < text.length ? "…" : ""}`;
}

let filesSearched = 0;
let found = 0;

function searchFile(abs, rel, maxBytes) {
  let buf;
  try {
    const { size } = fs.statSync(abs);
    if (size > maxBytes) return looksBinary(abs) ? undefined : skip("large", rel);
    buf = fs.readFileSync(abs);
  } catch {
    return skip("unreadable", rel);
  }
  const text = decode(buf);
  if (text === null) return;
  filesSearched += 1;
  const lines = text.split(/\r?\n/);
  const batch = [];
  for (let i = 0; i < lines.length && found < limit; i += 1) {
    const match = lineRegex.exec(lines[i]);
    if (!match) continue;
    found += 1;
    batch.push(`${rel}:${i + 1}: ${clip(lines[i], match.index)}`);
  }
  if (batch.length > 0) parentPort.postMessage({ type: "matches", lines: batch });
}

const isFile = fs.statSync(root).isFile();
if (mode === "grep") {
  if (isFile) searchFile(root, posix(cwd, root), MAX_NAMED_FILE_BYTES);
  else {
    walk((abs, rel) => {
      if (nameMatches(abs, rel)) searchFile(abs, rel, MAX_FILE_BYTES);
      return found < limit;
    });
  }
  parentPort.postMessage({ type: "done", filesSearched, truncated: found >= limit, skipped, skippedCounts });
} else {
  const hits = [];
  const add = (abs, rel) => {
    try {
      hits.push({ rel, mtimeMs: fs.statSync(abs).mtimeMs });
    } catch {
      // Deleted while searching.
    }
  };
  if (isFile) add(root, posix(cwd, root));
  else walk((abs, rel) => { if (nameMatches(abs, rel)) add(abs, rel); });
  hits.sort((a, b) => b.mtimeMs - a.mtimeMs);
  parentPort.postMessage({ type: "done", total: hits.length, files: hits.slice(0, limit).map((hit) => hit.rel), skipped, skippedCounts });
}
