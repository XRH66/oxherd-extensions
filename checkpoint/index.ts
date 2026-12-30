// extensions/checkpoint/index.ts
// Lightweight per-turn file checkpoint & rewind extension for Pi 1.10+ on Win11 x64
// - Reads the original file right before write/edit runs and records it only once the file has really changed
// - Rewinding to a turn also takes back every later turn; files changed by anyone else in between are called out
// - Every rollback can itself be undone with /rewind undo

import * as os from "node:os";
import * as path from "node:path";
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CheckpointStore, emptyState, readFileState, removeExpired, type CheckpointState, type FileChange, type FileHash, type TurnCheckpoint, type UndoEntry } from "./store.ts";
import { toolPathCandidates } from "./toolPath.ts";
import { countLineStats, type LineStats } from "./lineStats.ts";

const MAX_CHECKPOINTS = 30;
const MAX_UNDO = 10;
const FILE_TOOLS = new Set(["write", "edit"]);
const COMMAND_TOOLS = new Set(["bash", "powershell", "bg_run"]);
const TOO_LARGE = "超过 5 MB";
// Pi 退回或切换分支时只改内存里的叶节点；补一条空记录才能把新位置写进会话文件，后台重启后不会退回原处。
const TREE_POSITION_ENTRY = "xh-tree-position";

interface PendingChange {
  absPath: string;
  relPath: string;
  before: FileHash;
  content?: Buffer;
  /** Why the original could not be saved. */
  reason?: string;
}

/** One file of a rollback: `target` is what it will become. */
interface PlannedFile {
  absPath: string;
  relPath: string;
  current: FileHash;
  target: FileHash;
  changedSince: boolean;
  /** Set when the current content cannot be saved, so this file cannot be brought back afterwards. */
  noUndo?: boolean;
  error?: string;
}

interface RewindResult {
  restored: string[];
  deleted: string[];
  errors: string[];
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toTimeString().slice(0, 8);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const keyOf = (absPath: string) => absPath.toLowerCase();

function displayPath(cwd: string, absPath: string): string {
  const rel = path.relative(cwd, absPath);
  return (rel.startsWith("..") || path.isAbsolute(rel) ? absPath : rel).replace(/\\/g, "/");
}

export default function checkpointExtension(pi: ExtensionAPI, options: { storeRoot?: string } = {}) {
  const storeRoot = options.storeRoot ?? path.join(os.homedir(), ".pi", "agent", "xh-checkpoints");
  let state: CheckpointState = emptyState();
  let store = new CheckpointStore(undefined);
  let current: TurnCheckpoint | null = null;
  /** 检查点建立时分支末尾的记录编号；null 表示当时分支为空，undefined 表示没有取到。 */
  let turnAnchorId: string | null | undefined;
  /** By tool call: every place the path may name, so usually one entry. */
  const pending = new Map<string, PendingChange[]>();

  const hasContent = (turn: TurnCheckpoint) => turn.files.length > 0 || turn.unsaved.length > 0;
  const allTurns = () => (current && hasContent(current) ? [...state.turns, current] : state.turns);
  /** The open turn is saved too, so a crash in the middle of a turn keeps what was recorded. */
  const save = () => store.save({ ...state, turns: allTurns() }).catch(() => undefined);

  function openTurn(anchorEntryId?: string | null): TurnCheckpoint {
    if (current === null) {
      state.seq += 1;
      current = { id: state.seq, createdAt: new Date().toISOString(), files: [], unsaved: [], commands: 0 };
      turnAnchorId = anchorEntryId;
    }
    return current;
  }

  function closeTurn(endEntryId?: string | null): void {
    if (current && hasContent(current)) {
      if (endEntryId) current.endEntryId = endEntryId;
      state.turns = [...state.turns, current].slice(-MAX_CHECKPOINTS);
    }
    current = null;
    turnAnchorId = undefined;
  }

  /** 这一轮第一次记到文件改动时，从当前分支取检查点建立之后的第一条用户消息。 */
  function captureUserEntry(turn: TurnCheckpoint, ctx: ExtensionContext): void {
    if (turn.userEntryId !== undefined || turnAnchorId === undefined) return;
    const branch = ctx.sessionManager?.getBranch?.();
    if (!branch) return;
    let from = 0;
    if (turnAnchorId !== null) {
      const anchorIndex = branch.findIndex((entry) => entry.id === turnAnchorId);
      if (anchorIndex === -1) return;
      from = anchorIndex + 1;
    }
    const firstUser = branch.slice(from).find((entry) => entry.type === "message" && entry.message.role === "user");
    if (firstUser) turn.userEntryId = firstUser.id;
  }

  async function snapshot(absPath: string, cwd: string): Promise<PendingChange> {
    const change: PendingChange = { absPath, relPath: displayPath(cwd, absPath), before: null };
    try {
      const now = await readFileState(absPath);
      change.before = now.hash;
      change.content = now.content;
      if (now.tooLarge) change.reason = TOO_LARGE;
    } catch (error) {
      change.reason = message(error); // Never block tool execution if the snapshot read fails.
    }
    return change;
  }

  async function recordChange(change: PendingChange, ctx: ExtensionContext): Promise<void> {
    const turn = openTurn();
    captureUserEntry(turn, ctx);
    const same = (item: { relPath: string }) => item.relPath.toLowerCase() === change.relPath.toLowerCase();
    const known = turn.files.find(same);
    let reason = change.reason;
    let after: FileHash = null;
    try {
      after = (await readFileState(change.absPath)).hash;
      if (!known && !reason && change.before !== null) await store.put(change.before, change.content!);
    } catch (error) {
      reason ??= message(error);
    }
    if (known) known.after = after;
    else if (reason) {
      if (!turn.unsaved.some(same)) turn.unsaved.push({ relPath: change.relPath, reason });
    } else if (!turn.unsaved.some(same)) {
      turn.files.push({ absPath: change.absPath, relPath: change.relPath, before: change.before, after });
    }
    // New work on top of a rollback: undoing that rollback would now overwrite it.
    state.undo = [];
    await save();
  }

  function originalBytes(change: PendingChange): Buffer | undefined {
    if (change.reason) return undefined;
    if (change.before === null) return Buffer.alloc(0);
    return change.content;
  }

  /** Only a successful write has line counts; ambiguous or unreadable sides give up instead of guessing. */
  async function lineStatsForWrite(changes: PendingChange[]): Promise<LineStats | undefined> {
    try {
      if (changes.length === 1) {
        const written = changes[0];
        const now = await readFileState(written.absPath);
        return countLineStats(written.absPath, originalBytes(written), now.content);
      }
      let unknown = false;
      const changed: { change: PendingChange; content?: Buffer }[] = [];
      for (const change of changes) {
        try {
          const now = await readFileState(change.absPath);
          if (now.hash !== change.before) changed.push({ change, content: now.content });
        } catch {
          unknown = true;
        }
      }
      if (unknown || changed.length !== 1) return undefined;
      return countLineStats(changed[0].change.absPath, originalBytes(changed[0].change), changed[0].content);
    } catch {
      return undefined;
    }
  }

  /** What rolling these turns back means for each file, compared with what is on disk now. */
  async function planFiles(changes: FileChange[]): Promise<PlannedFile[]> {
    const merged = new Map<string, FileChange & { gap: boolean }>();
    for (const change of changes) {
      const seen = merged.get(keyOf(change.absPath));
      if (!seen) merged.set(keyOf(change.absPath), { ...change, gap: false });
      else {
        if (seen.after !== change.before) seen.gap = true;
        seen.after = change.after;
      }
    }
    return Promise.all([...merged.values()].map(async (file) => {
      const base = { absPath: file.absPath, relPath: file.relPath, target: file.before };
      try {
        const now = await readFileState(file.absPath);
        return { ...base, current: now.hash, changedSince: now.hash !== file.before && (file.gap || now.hash !== file.after), noUndo: now.tooLarge };
      } catch (error) {
        return { ...base, current: null, changedSince: false, error: message(error) };
      }
    }));
  }

  const signature = (files: PlannedFile[]) => JSON.stringify(files.map((file) => [file.absPath, file.current]));

  function describe(files: PlannedFile[], turns: TurnCheckpoint[]): string {
    const lines = files.map((file) => {
      if (file.error) return `- 无法回滚：${file.relPath}（${file.error}）`;
      if (file.current === file.target) return `- 已是原样：${file.relPath}`;
      const notes = [
        ...(file.changedSince ? ["智能体修改后存在其他改动，将一并覆盖"] : []),
        ...(file.noUndo ? [`${TOO_LARGE}，回滚后无法撤销`] : []),
      ];
      return `- ${file.target === null ? "删除新建文件" : "还原"}：${file.relPath}${notes.length > 0 ? `（⚠ ${notes.join("；")}）` : ""}`;
    });
    return [lines.join("\n"), notCovered(turns)].filter(Boolean).join("\n\n");
  }

  /** Changes of these turns that a rollback leaves alone. */
  function notCovered(turns: TurnCheckpoint[]): string {
    const unsaved = new Map(turns.flatMap((turn) => turn.unsaved).map((item) => [item.relPath, item.reason]));
    const commands = turns.reduce((sum, turn) => sum + turn.commands, 0);
    return [
      ...(unsaved.size > 0 ? [`未备份，不会回滚：${[...unsaved].map(([name, reason]) => `${name}（${reason}）`).join("、")}`] : []),
      ...(commands > 0 ? [`期间运行过 ${commands} 条命令，命令修改的文件不在检查点中，不会回滚。`] : []),
    ].join("\n");
  }

  /** Puts every planned file into its target state; returns what was replaced so the step can be undone. */
  async function applyFiles(files: PlannedFile[]): Promise<RewindResult & { replaced: FileChange[] }> {
    const result: RewindResult & { replaced: FileChange[] } = { restored: [], deleted: [], errors: [], replaced: [] };
    for (const file of files) {
      if (!file.error && file.current === file.target) continue;
      try {
        if (file.error) throw new Error(file.error);
        const next = file.target === null ? null : await store.get(file.target);
        const now = await readFileState(file.absPath);
        if (now.hash !== file.current) throw new Error("文件刚被修改，未回滚");
        if (now.hash !== null && now.content) await store.put(now.hash, now.content);
        if (next === null) {
          await fs.promises.rm(file.absPath);
          result.deleted.push(file.relPath);
        } else {
          await fs.promises.mkdir(path.dirname(file.absPath), { recursive: true });
          await fs.promises.writeFile(file.absPath, next);
          result.restored.push(file.relPath);
        }
        if (!now.tooLarge) result.replaced.push({ absPath: file.absPath, relPath: file.relPath, before: now.hash, after: file.target });
      } catch (error) {
        result.errors.push(`${file.relPath}: ${message(error)}`);
      }
    }
    return result;
  }

  function summarizeHistory(): string {
    const all = allTurns();
    const lines = all
      .slice()
      .reverse()
      .map((turn) => {
        const names = [
          ...turn.files.map((f) => (f.before === null ? `${f.relPath} (新建)` : f.relPath)),
          ...turn.unsaved.map((f) => `${f.relPath} (未备份：${f.reason})`),
        ];
        return `#${turn.id} [${formatTime(turn.createdAt)}] · ${names.length} 个文件: ${names.join(", ")}`;
      });
    if (lines.length === 0) lines.push("当前会话暂无可回滚的文件改动。");
    if (state.undo.length > 0) lines.push(`上一次回滚（#${state.undo.at(-1)!.fromId}）可以用 /rewind undo 撤销。`);
    lines.push("仅记录 write / edit 修改的文件，不包含命令行和子智能体修改的文件。");
    return lines.join("\n");
  }

  interface Request {
    title: string;
    intro: string;
    changes: FileChange[];
    turns: TurnCheckpoint[];
    /** Updates the lists after the files are done. */
    finish(result: RewindResult & { replaced: FileChange[] }): void;
  }

  function rewindRequest(target: TurnCheckpoint): Request {
    const turns = allTurns().filter((turn) => turn.id >= target.id);
    const later = turns.slice(1).map((turn) => `#${turn.id}`);
    return {
      title: `确认回滚检查点 #${target.id}`,
      intro: `文件恢复到 #${target.id} 修改之前${later.length > 0 ? `，后续的 ${later.join("、")} 一并回滚` : ""}：`,
      changes: turns.flatMap((turn) => turn.files),
      turns,
      finish(result) {
        const complete = result.errors.length === 0;
        const removed = complete ? turns : [];
        if (complete) {
          const gone = new Set(turns.map((turn) => turn.id));
          state.turns = state.turns.filter((turn) => !gone.has(turn.id));
          if (current && gone.has(current.id)) current = null;
        }
        if (result.replaced.length > 0) state.undo = [...state.undo, { fromId: target.id, files: result.replaced, removed }].slice(-MAX_UNDO);
      },
    };
  }

  function undoRequest(entry: UndoEntry): Request {
    return {
      title: `确认撤销回滚 #${entry.fromId}`,
      intro: "文件恢复到该次回滚之前：",
      changes: entry.files,
      turns: [],
      finish(result) {
        if (result.errors.length > 0) return;
        state.undo = state.undo.filter((item) => item !== entry);
        state.turns = [...state.turns, ...entry.removed].sort((a, b) => a.id - b.id);
      },
    };
  }

  function findUserMessage(id: string, ctx: ExtensionContext) {
    const entry = ctx.sessionManager?.getEntry?.(id);
    return entry?.type === "message" && entry.message.role === "user" ? entry : undefined;
  }

  /** 中途送达的消息和前一条共用一个检查点：从那一轮的末尾往回走，先碰到它，才碰到那一轮的第一条消息。 */
  function sharesEarlierSnapshot(id: string, ctx: ExtensionContext): boolean {
    const turns = allTurns();
    if (turns.some((turn) => turn.userEntryId === id)) return false;
    return turns.some((turn) => {
      if (!turn.userEntryId) return false;
      let cursor = turn === current ? ctx.sessionManager.getLeafId() : turn.endEntryId;
      while (cursor && cursor !== turn.userEntryId) {
        if (cursor === id) return true;
        cursor = ctx.sessionManager.getEntry(cursor)?.parentId;
      }
      return false;
    });
  }

  /** 这条消息那一轮的检查点；那一轮没改文件，就是它之后最早的一个。 */
  function checkpointForMessage(entry: { id: string; timestamp: string }): TurnCheckpoint | undefined {
    const sentAt = Date.parse(entry.timestamp);
    return allTurns().find((turn) => turn.userEntryId === entry.id || Date.parse(turn.createdAt) > sentAt);
  }

  /** Shows what will happen, asks, and does it. Returns undefined when the user says no. */
  async function run(request: Request, ctx: ExtensionContext): Promise<{ text: string; ok: boolean; result: RewindResult } | undefined> {
    const files = await planFiles(request.changes);
    const nothing: RewindResult = { restored: [], deleted: [], errors: [] };
    if (files.every((file) => !file.error && file.current === file.target)) {
      const rest = notCovered(request.turns);
      return { text: `没有需要回滚的文件：检查点中的文件已是原内容。${rest ? `\n${rest}` : ""}`, ok: false, result: nothing };
    }
    const approved = await ctx.ui.confirm(request.title, `${request.intro}\n\n${describe(files, request.turns)}`, { blockedKind: "permission" });
    if (!approved) return undefined;
    if (signature(await planFiles(request.changes)) !== signature(files)) {
      return { text: "等待确认期间文件发生变化，未回滚。请重新操作。", ok: false, result: nothing };
    }
    const { replaced, ...result } = await applyFiles(files);
    request.finish({ ...result, replaced });
    await save();
    const rest = notCovered(request.turns);
    const text = [
      `${request.title.replace("确认", "已")}：还原 ${result.restored.length} 个，删除新建 ${result.deleted.length} 个${result.errors.length > 0 ? `，失败 ${result.errors.length} 个` : ""}`,
      ...(result.restored.length > 0 ? [`已还原：${result.restored.join(", ")}`] : []),
      ...(result.deleted.length > 0 ? [`已删除新建：${result.deleted.join(", ")}`] : []),
      ...(result.errors.length > 0 ? [`失败：${result.errors.join("; ")}`] : []),
      ...(rest ? [rest] : []),
      ...(request.turns.length > 0 && replaced.length > 0 ? ["如需撤销本次回滚，请发送 /rewind undo（智能体再次修改文件之前有效）。"] : []),
    ].join("\n");
    return { text, ok: result.errors.length === 0, result };
  }

  pi.on("session_start", async (_event, ctx) => {
    current = null;
    turnAnchorId = undefined;
    pending.clear();
    const persisted = ctx.sessionManager?.getSessionFile?.() ? ctx.sessionManager.getSessionId() : undefined;
    store = new CheckpointStore(persisted && /^[\w.-]+$/.test(persisted) ? path.join(storeRoot, persisted) : undefined);
    state = await store.load();
    if (persisted) void removeExpired(storeRoot);
  });
  // Going back to an earlier message leaves the files as they are, so their checkpoints stay valid too.
  pi.on("session_tree", async (event) => {
    closeTurn(event.oldLeafId);
    await save();
    // 位置没变，或者已经写了总结记录，就不用补。
    if (event.summaryEntry || event.newLeafId === event.oldLeafId) return;
    try {
      pi.appendEntry(TREE_POSITION_ENTRY, {});
    } catch {
      // 补记录失败不能中断退回；内存里的新位置仍然有效。
    }
  });
  // One user request = one snapshot, even when the settle gate makes the agent continue mid-request.
  // before_agent_start only reuses/creates the open turn; agent_end no longer commits.
  pi.on("before_agent_start", async (_event, ctx) => {
    if (current === null) openTurn(ctx.sessionManager?.getLeafId?.());
  });
  pi.on("agent_settled", async (_event, ctx) => {
    const changed = current !== null && hasContent(current);
    closeTurn(ctx.sessionManager?.getLeafId?.());
    if (changed) await save();
  });

  // Read the original bytes right before write/edit executes. Other extensions may still block the call.
  pi.on("tool_call", async (event, ctx) => {
    if (!FILE_TOOLS.has(event.toolName)) return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const rawTarget = String(input.path ?? input.file_path ?? "");
    if (!rawTarget.trim()) return undefined;
    let places: string[];
    try {
      places = toolPathCandidates(rawTarget, ctx.cwd);
    } catch {
      return undefined; // The tool rejects this path as well.
    }
    pending.set(event.toolCallId, await Promise.all(places.map((absPath) => snapshot(absPath, ctx.cwd))));
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    if (COMMAND_TOOLS.has(event.toolName)) openTurn().commands += 1;
    const changes = pending.get(event.toolCallId);
    if (!changes) return undefined;
    pending.delete(event.toolCallId);
    for (const change of changes) {
      if (event.isError || changes.length > 1) {
        // A failed call usually left the file alone; an interrupted write may not have. And of several places the
        // path may name, only the one the tool wrote to has changed.
        const now = await readFileState(change.absPath).catch(() => undefined);
        if (!now || now.hash === change.before) continue;
      }
      await recordChange(change, ctx);
    }
    if (event.isError || event.toolName !== "write") return undefined;
    const lineStats = await lineStatsForWrite(changes);
    if (!lineStats) return undefined;
    const existing = event.details && typeof event.details === "object" && !Array.isArray(event.details) ? (event.details as Record<string, unknown>) : {};
    return { details: { ...existing, lineStats } };
  });
  // Blocked calls never reach tool_result.
  pi.on("tool_execution_end", async (event) => {
    pending.delete(event.toolCallId);
  });

  pi.registerCommand("rewind", {
    description: "查看或回滚最近轮次的文件改动：/rewind [list | last | <编号> | message <消息编号> | undo]",
    handler: async (args, ctx) => {
      const raw = (args ?? "").trim();
      const arg = raw.toLowerCase();
      if (arg === "" || arg === "list") {
        ctx.ui?.notify?.(`文件检查点：\n${summarizeHistory()}`, "info");
        return;
      }
      let request: Request | undefined;
      const parts = raw.split(/\s+/);
      if (parts[0]?.toLowerCase() === "message") {
        const id = parts.slice(1).join(" ");
        const entry = id ? findUserMessage(id, ctx) : undefined;
        if (!entry) {
          ctx.ui?.notify?.("未找到该消息", "warning");
          return;
        }
        if (sharesEarlierSnapshot(id, ctx)) {
          ctx.ui?.notify?.("该消息与前一条消息共用快照，无法单独还原", "warning");
          return;
        }
        const target = checkpointForMessage(entry);
        if (!target) {
          ctx.ui?.notify?.("该消息之后没有可还原的文件改动", "warning");
          return;
        }
        request = rewindRequest(target);
      } else {
        const all = allTurns();
        const undo = state.undo.at(-1);
        const target = arg === "last" ? all.at(-1) : all.find((turn) => turn.id === Number(arg.replace(/^#/, "")));
        request = arg === "undo" ? undo && undoRequest(undo) : target && rewindRequest(target);
        if (!request) {
          ctx.ui?.notify?.(arg === "undo" ? "没有可撤销的回滚。" : `未找到检查点“${arg}”，可用 /rewind list 查看编号。`, "warning");
          return;
        }
      }
      if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return;
      const outcome = await run(request, ctx);
      if (outcome) ctx.ui.notify(outcome.text, outcome.ok ? "info" : "warning");
    },
  });

  pi.registerTool({
    name: "checkpoint_list",
    label: "List Checkpoints",
    executionMode: "parallel",
    promptSnippet: "List recent per-turn file modification checkpoints available for rewind",
    description: "List recent per-turn file snapshots recorded for write/edit operations in this session. Files changed by shell commands or subagents are not recorded.",
    parameters: Type.Object({}),
    async execute() {
      const all = allTurns();
      return {
        content: [{ type: "text", text: summarizeHistory() }],
        details: { count: all.length, ids: all.map((c) => c.id) },
      };
    },
  });

  pi.registerTool({
    name: "checkpoint_restore",
    label: "Restore Checkpoint",
    promptSnippet: "Restore workspace files back to a specific pre-turn checkpoint (requires user confirmation)",
    description:
      "Restore files changed by write/edit back to their state before the given checkpoint's turn. Later turns are rolled back with it. " +
      "Files changed by shell commands or subagents are not covered. Always requires user confirmation.",
    parameters: Type.Object({
      checkpointId: Type.Optional(Type.Number({ description: "Checkpoint ID from checkpoint_list (defaults to most recent)" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
      const reply = (text: string, details: Record<string, unknown>) => ({ content: [{ type: "text" as const, text }], details });
      const all = allTurns();
      const target = typeof params.checkpointId === "number" ? all.find((turn) => turn.id === params.checkpointId) : all.at(-1);
      if (!target) return reply("未找到对应的文件检查点。", { ok: false });
      if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return reply("当前无交互确认界面，已拒绝自动回滚文件。", { ok: false });
      const request = rewindRequest(target);
      const outcome = await run({ ...request, intro: `智能体请求回滚。${request.intro}` }, ctx);
      if (!outcome) return reply("用户取消了文件回滚。", { ok: false, cancelled: true });
      return reply(outcome.text, { ok: outcome.ok, checkpointId: target.id, ...outcome.result });
    },
  });
}
