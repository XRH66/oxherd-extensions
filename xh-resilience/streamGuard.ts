// extensions/xh-resilience/streamGuard.ts
// Guards an active LLM response stream against two real failure modes that Pi's provider loop does not catch:
//   1. Repetition / JSON-key degeneration loops or metadata tool argument bloat (e.g. verifyTimeoutSeconds_0..27342);
//   2. Half-open SSE stream stalls (headers arrived or mid-stream silence with no TCP close).
// Pure detectors + timer/state machine + context sanitizer so degenerate payloads are never fed back to the model.

import { createTimerSlot, type HostRuntime } from "./hostRuntime.ts";

export type StreamGuardReason = "repetition_loop" | "stream_stall";

export interface StreamGuardTrip {
  reason: StreamGuardReason;
  detail: string;
  toolName?: string;
  at: number;
}

/** Control/metadata tools whose legitimate JSON arguments should never exceed 32 KB. */
export const LIGHTWEIGHT_TOOLS: ReadonlySet<string> = new Set([
  "orch_sync_tasks",
  "ask_user",
  "read",
  "subagent_toggle",
  "expect_quiet",
]);

/** Tools that commonly write large code/data payloads: keep stricter numbered-key threshold to avoid false positives. */
const LARGE_PAYLOAD_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "bash",
  "powershell",
  "blender_py",
  "blender_run",
]);

export const LIGHTWEIGHT_TOOL_MAX_BYTES = 32 * 1024;
const WINDOW_CHARS = 8_192;
const CHECK_STRIDE_CHARS = 256;
const EXACT_PERIOD_MIN = 8;
const EXACT_PERIOD_MAX = 256;
const EXACT_REPEAT_MIN_COUNT = 12;
const EXACT_REPEAT_MIN_SPAN = 160;
const NUMBERED_KEY_WINDOW_TOKENS = 64;
const NUMBERED_KEY_DEFAULT_THRESHOLD = 24;
const NUMBERED_KEY_LARGE_TOOL_THRESHOLD = 40;
const CONTEXT_SANITY_MIN_BYTES = 512;

export const SANITIZED_PLACEHOLDER =
  "[已自动清理：该轮模型输出发生异常复读/参数膨胀并已中止，已省略冗余内容以避免干扰后续推理]";

/**
 * Detects numbered/repeated JSON key degeneration such as:
 * `"verifyTimeoutSeconds_0", "verifyTimeoutSeconds_1", ..., "verifyTimeoutSeconds_25"`.
 */
export function detectNumberedKeyLoop(text: string, threshold = NUMBERED_KEY_DEFAULT_THRESHOLD): string | null {
  if (text.length < 256) return null;
  const tail = text.length > WINDOW_CHARS ? text.slice(-WINDOW_CHARS) : text;
  const tokens: string[] = [];
  // 排除冒号/逗号等 JSON 分隔符，防止窗口从引号中间截断导致引号奇偶错位漏扫键名。
  const re = /"([A-Za-z_\u4e00-\u9fff][A-Za-z0-9_.\-\u4e00-\u9fff ]{1,63})"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(tail)) !== null) {
    tokens.push(match[1]);
  }
  if (tokens.length < threshold) return null;
  const recent = tokens.slice(-NUMBERED_KEY_WINDOW_TOKENS);
  const counts = new Map<string, number>();
  for (const raw of recent) {
    if (!/\d/.test(raw)) continue;
    const norm = raw.replace(/\d+/g, "#");
    // Require a meaningful identifier/key prefix, not bare numbers like "123".
    if (!/[A-Za-z_\u4e00-\u9fff]{2,}/.test(norm)) continue;
    const next = (counts.get(norm) ?? 0) + 1;
    counts.set(norm, next);
    if (next >= threshold) {
      return `检测到重复编号字段 "${norm}"（窗口内已重复 ${next} 次）`;
    }
  }
  return null;
}

/**
 * Detects exact verbatim cyclic repetition at the tail of streamed text/thinking/tool arguments.
 * Ignores trivial whitespace or separator runs (fewer than 3 distinct non-whitespace chars).
 */
export function detectExactPeriodLoop(text: string): string | null {
  if (text.length < EXACT_REPEAT_MIN_SPAN) return null;
  const tail = text.length > 4_096 ? text.slice(-4_096) : text;
  const len = tail.length;
  for (let period = EXACT_PERIOD_MIN; period <= EXACT_PERIOD_MAX; period += 1) {
    const minNeeded = Math.max(period * EXACT_REPEAT_MIN_COUNT, EXACT_REPEAT_MIN_SPAN);
    if (len < minNeeded) continue;
    const unit = tail.slice(len - period);
    const nonSpace = unit.replace(/\s+/g, "");
    if (nonSpace.length < 4) continue;
    if (new Set(nonSpace).size < 3) continue;
    let count = 1;
    let pos = len - period * 2;
    while (pos >= 0 && tail.slice(pos, pos + period) === unit) {
      count += 1;
      pos -= period;
      if (count >= EXACT_REPEAT_MIN_COUNT && count * period >= EXACT_REPEAT_MIN_SPAN) {
        const preview = unit.replace(/\s+/g, " ").trim().slice(0, 40);
        return `检测到连续复读片段 “${preview}”（连续重复 ${count} 次）`;
      }
    }
  }
  return null;
}

/** Detects abnormal argument inflation on lightweight control/metadata tools. */
export function detectToolArgBloat(toolName: string, streamedChars: number): string | null {
  if (!LIGHTWEIGHT_TOOLS.has(toolName)) return null;
  if (streamedChars <= LIGHTWEIGHT_TOOL_MAX_BYTES) return null;
  return `工具 ${toolName} 参数体积异常膨胀（已超过 ${Math.floor(LIGHTWEIGHT_TOOL_MAX_BYTES / 1024)} KB）`;
}

function isDegenerateToolCallBlock(block: any): boolean {
  if (!block || typeof block !== "object" || block.type !== "toolCall") return false;
  const name = typeof block.name === "string" ? block.name : "";
  let serialized = "";
  try {
    serialized = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
  } catch {
    return false;
  }
  if (serialized.length < CONTEXT_SANITY_MIN_BYTES) return false;
  if (detectToolArgBloat(name, serialized.length) !== null) return true;
  const threshold = LARGE_PAYLOAD_TOOLS.has(name) ? NUMBERED_KEY_LARGE_TOOL_THRESHOLD : NUMBERED_KEY_DEFAULT_THRESHOLD;
  if (detectNumberedKeyLoop(serialized, threshold) !== null) return true;
  if (detectExactPeriodLoop(serialized) !== null) return true;
  return false;
}

/**
 * Strips degenerate/bloated toolCall blocks from aborted or length-truncated assistant messages before sending
 * context back to the model, preventing 1MB+ garbage loops from re-infecting subsequent turns.
 */
export function sanitizeContextMessages(messages: any[], trippedTimestamps?: ReadonlySet<number>): any[] | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  let next: any[] | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object" || msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
    const stop = typeof msg.stopReason === "string" ? msg.stopReason : "";
    const ts = typeof msg.timestamp === "number" ? msg.timestamp : null;
    const flagged = stop === "aborted" || stop === "length" || (ts !== null && trippedTimestamps?.has(ts) === true);
    if (!flagged) continue;

    let changed = false;
    const cleaned = msg.content.map((block: any) => {
      if (isDegenerateToolCallBlock(block)) {
        changed = true;
        return { type: "text", text: SANITIZED_PLACEHOLDER };
      }
      if (
        block &&
        typeof block === "object" &&
        (block.type === "text" || block.type === "thinking") &&
        typeof (block.text ?? block.thinking) === "string"
      ) {
        const body = String(block.text ?? block.thinking);
        if (body.length >= 4_096 && detectExactPeriodLoop(body) !== null) {
          changed = true;
          return block.type === "thinking"
            ? { ...block, thinking: SANITIZED_PLACEHOLDER }
            : { type: "text", text: SANITIZED_PLACEHOLDER };
        }
      }
      return block;
    });
    if (changed) {
      if (next === null) next = messages.slice();
      next[i] = { ...msg, content: cleaned };
    }
  }
  return next;
}

export interface StreamGuard {
  onTurnStart(ctx: any): void;
  onMessageStart(message: any, ctx: any): void;
  onMessageUpdate(event: any, ctx: any): void;
  onMessageEnd(message: any): void;
  onToolExecutionStart(toolCallId: string): void;
  onToolExecutionEnd(toolCallId: string): void;
  onUserInput(): void;
  consumeTrip(): StreamGuardTrip | null;
  sanitizeMessages(messages: any[]): any[] | null;
  clear(): void;
}

export interface StreamGuardOptions {
  onTrip?: (trip: StreamGuardTrip, ctx: any) => void;
}

interface StreamBuffer {
  text: string;
  totalLen: number;
  sinceCheck: number;
  toolName: string;
}

function appendWindow(buf: StreamBuffer, delta: string): void {
  buf.totalLen += delta.length;
  buf.sinceCheck += delta.length;
  buf.text += delta;
  if (buf.text.length > WINDOW_CHARS * 2) {
    buf.text = buf.text.slice(-WINDOW_CHARS);
  }
}

export function createStreamGuard(runtime: HostRuntime, options: StreamGuardOptions = {}): StreamGuard {
  const stallTimer = createTimerSlot(runtime);
  const activeTools = new Set<string>();
  const trippedTimestamps = new Set<number>();

  let phase: "idle" | "awaiting_first" | "streaming" = "idle";
  let pendingTrip: StreamGuardTrip | null = null;
  let trippedCurrentTurn = false;
  let activeCtx: any = null;
  let textBuf: StreamBuffer = { text: "", totalLen: 0, sinceCheck: 0, toolName: "" };
  let thinkingBuf: StreamBuffer = { text: "", totalLen: 0, sinceCheck: 0, toolName: "" };
  const toolBufs = new Map<number, StreamBuffer>();

  function resetBuffers(): void {
    textBuf = { text: "", totalLen: 0, sinceCheck: 0, toolName: "" };
    thinkingBuf = { text: "", totalLen: 0, sinceCheck: 0, toolName: "" };
    toolBufs.clear();
  }

  function armStallTimer(mode: "awaiting_first" | "streaming"): void {
    stallTimer.cancel();
    if (runtime.isClosing() || activeTools.size > 0 || trippedCurrentTurn) return;
    const cfg = runtime.settings();
    const sec = mode === "awaiting_first" ? cfg.streamFirstByteSeconds : cfg.streamIdleSeconds;
    if (!Number.isFinite(sec) || sec <= 0) return;
    const ms = Math.round(sec * 1000);
    stallTimer.start(() => {
      if (runtime.isClosing() || activeTools.size > 0 || trippedCurrentTurn || phase !== mode) return;
      const detail =
        mode === "awaiting_first"
          ? `等待模型首个输出超过 ${sec} 秒无响应`
          : `模型流式输出连续 ${sec} 秒无新内容`;
      triggerTrip({ reason: "stream_stall", detail, at: runtime.nowMs() }, activeCtx);
    }, ms);
  }

  function triggerTrip(trip: StreamGuardTrip, ctx: any): void {
    if (trippedCurrentTurn) return;
    trippedCurrentTurn = true;
    phase = "idle";
    stallTimer.cancel();
    pendingTrip = trip;
    try {
      options.onTrip?.(trip, ctx);
    } catch {
      // Never throw into Pi's event bus.
    }
    try {
      ctx?.abort?.();
    } catch {
      // Abort failure must not crash the extension.
    }
  }

  function resolveToolName(assistantMessageEvent: any, message: any, contentIndex: number): string {
    const partial = assistantMessageEvent?.partial ?? message;
    const block = Array.isArray(partial?.content) ? partial.content[contentIndex] : undefined;
    if (block && typeof block.name === "string" && block.name !== "") return block.name;
    return "";
  }

  function inspectToolBuffer(buf: StreamBuffer, ctx: any): void {
    if (!runtime.settings().streamGuardEnabled) return;
    const bloat = detectToolArgBloat(buf.toolName, buf.totalLen);
    if (bloat !== null) {
      triggerTrip({ reason: "repetition_loop", detail: bloat, toolName: buf.toolName || undefined, at: runtime.nowMs() }, ctx);
      return;
    }
    if (buf.sinceCheck < CHECK_STRIDE_CHARS) return;
    buf.sinceCheck = 0;
    const threshold = LARGE_PAYLOAD_TOOLS.has(buf.toolName)
      ? NUMBERED_KEY_LARGE_TOOL_THRESHOLD
      : NUMBERED_KEY_DEFAULT_THRESHOLD;
    const keyLoop = detectNumberedKeyLoop(buf.text, threshold);
    if (keyLoop !== null) {
      triggerTrip(
        {
          reason: "repetition_loop",
          detail: (buf.toolName ? `工具 ${buf.toolName} 参数` : "工具参数") + keyLoop,
          toolName: buf.toolName || undefined,
          at: runtime.nowMs(),
        },
        ctx,
      );
      return;
    }
    const exactLoop = detectExactPeriodLoop(buf.text);
    if (exactLoop !== null) {
      triggerTrip(
        {
          reason: "repetition_loop",
          detail: (buf.toolName ? `工具 ${buf.toolName} 参数` : "工具参数") + exactLoop,
          toolName: buf.toolName || undefined,
          at: runtime.nowMs(),
        },
        ctx,
      );
    }
  }

  function inspectTextBuffer(buf: StreamBuffer, label: string, ctx: any): void {
    if (!runtime.settings().streamGuardEnabled) return;
    if (buf.sinceCheck < CHECK_STRIDE_CHARS) return;
    buf.sinceCheck = 0;
    const exactLoop = detectExactPeriodLoop(buf.text);
    if (exactLoop !== null) {
      triggerTrip({ reason: "repetition_loop", detail: label + exactLoop, at: runtime.nowMs() }, ctx);
    }
  }

  return {
    onTurnStart(ctx) {
      activeCtx = ctx ?? activeCtx;
      trippedCurrentTurn = false;
      resetBuffers();
      phase = "awaiting_first";
      armStallTimer("awaiting_first");
    },
    onMessageStart(message, ctx) {
      activeCtx = ctx ?? activeCtx;
      if (message?.role !== "assistant") return;
      if (phase === "idle" && !trippedCurrentTurn) {
        resetBuffers();
        phase = "awaiting_first";
        armStallTimer("awaiting_first");
      }
    },
    onMessageUpdate(event, ctx) {
      activeCtx = ctx ?? activeCtx;
      if (trippedCurrentTurn) return;
      const ame = event?.assistantMessageEvent;
      if (!ame || typeof ame !== "object") return;
      phase = "streaming";
      armStallTimer("streaming");

      const type = ame.type;
      if (type === "toolcall_start") {
        const idx = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;
        const toolName = resolveToolName(ame, event?.message, idx);
        toolBufs.set(idx, { text: "", totalLen: 0, sinceCheck: 0, toolName });
        return;
      }
      if (type === "toolcall_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        const idx = typeof ame.contentIndex === "number" ? ame.contentIndex : 0;
        let buf = toolBufs.get(idx);
        if (!buf) {
          buf = { text: "", totalLen: 0, sinceCheck: 0, toolName: resolveToolName(ame, event?.message, idx) };
          toolBufs.set(idx, buf);
        } else if (buf.toolName === "") {
          buf.toolName = resolveToolName(ame, event?.message, idx);
        }
        appendWindow(buf, ame.delta);
        inspectToolBuffer(buf, activeCtx);
        return;
      }
      if (type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        appendWindow(textBuf, ame.delta);
        inspectTextBuffer(textBuf, "模型回复", activeCtx);
        return;
      }
      if (type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
        appendWindow(thinkingBuf, ame.delta);
        inspectTextBuffer(thinkingBuf, "模型思考", activeCtx);
      }
    },
    onMessageEnd(message) {
      if (message?.role !== "assistant") return;
      phase = "idle";
      stallTimer.cancel();
      if (trippedCurrentTurn && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)) {
        trippedTimestamps.add(message.timestamp);
        while (trippedTimestamps.size > 32) {
          const oldest = trippedTimestamps.values().next().value;
          if (oldest !== undefined) trippedTimestamps.delete(oldest);
        }
      }
      resetBuffers();
    },
    onToolExecutionStart(toolCallId) {
      activeTools.add(toolCallId || `tool-${activeTools.size}`);
      stallTimer.cancel();
    },
    onToolExecutionEnd(toolCallId) {
      activeTools.delete(toolCallId);
      if (activeTools.size === 0 && (phase === "awaiting_first" || phase === "streaming")) {
        armStallTimer(phase);
      }
    },
    onUserInput() {
      pendingTrip = null;
      trippedCurrentTurn = false;
      phase = "idle";
      stallTimer.cancel();
      activeTools.clear();
      resetBuffers();
    },
    consumeTrip() {
      const trip = pendingTrip;
      pendingTrip = null;
      trippedCurrentTurn = false;
      phase = "idle";
      stallTimer.cancel();
      activeTools.clear();
      resetBuffers();
      return trip;
    },
    sanitizeMessages(messages) {
      return sanitizeContextMessages(messages, trippedTimestamps);
    },
    clear() {
      pendingTrip = null;
      trippedCurrentTurn = false;
      phase = "idle";
      stallTimer.cancel();
      activeTools.clear();
      resetBuffers();
    },
  };
}
