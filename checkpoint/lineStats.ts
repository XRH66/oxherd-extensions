// extensions/checkpoint/lineStats.ts
// Added/removed line counts for write results, from Pi's own unified patch.

import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

export interface LineStats {
  added: number;
  removed: number;
}

const MAX_BYTES = 1024 * 1024;
/** Comparing grows with the square of the changed lines and blocks the whole service: 2000 take 0.1 s, 16000 take 7 s. */
const MAX_COMPARED_LINES = 2000;

/** Lines with their line ending, so a missing final newline still counts as a difference. */
const linesOf = (content: Buffer): string[] => content.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? [];

export function countLineStats(path: string, before: Buffer | undefined, after: Buffer | undefined): LineStats | undefined {
  if (!before || !after) return undefined;
  if (before.length > MAX_BYTES || after.length > MAX_BYTES) return undefined;
  if (before.includes(0) || after.includes(0)) return undefined;
  const old = linesOf(before);
  const now = linesOf(after);
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start += 1;
  let same = 0;
  while (same < old.length - start && same < now.length - start && old[old.length - 1 - same] === now[now.length - 1 - same]) same += 1;
  const oldRest = old.slice(start, old.length - same);
  const nowRest = now.slice(start, now.length - same);
  if (oldRest.length === 0 || nowRest.length === 0) return { added: nowRest.length, removed: oldRest.length };
  if (oldRest.length + nowRest.length > MAX_COMPARED_LINES) return undefined;
  const patch = generateUnifiedPatch(path, oldRest.join(""), nowRest.join(""), 0);
  let inHunks = false;
  let added = 0;
  let removed = 0;
  for (const line of patch.split("\n")) {
    if (!inHunks) {
      if (line.startsWith("@@")) inHunks = true;
      continue;
    }
    // Content lines keep their +/- prefix after the hunk starts; "\ No newline at end of file" starts with a backslash.
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}
