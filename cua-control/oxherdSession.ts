// extensions/cua-control/oxherdSession.ts
// oxherd_session: switch model or thinking level, rename the session, or compact it after this run settles.
// Confirmed actions use the permission dialog style of oxherd_kit; nothing changes without UI or consent.

import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { gatewayFile, NO_WINDOW_MESSAGE } from "./oxherdGateway.ts";

export const SESSION_DESCRIPTION = "改当前会话。action：model、thinking、compact 会先请用户确认；rename 直接改。compact 在这一轮结束后做，做完接着干。";
export const SESSION_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["model", "thinking", "compact", "rename"] },
    value: { type: "string", description: "模型名、档位、会话名，或压缩时要保留的重点" },
  },
  required: ["action"],
};
export const SESSION_DECLINED = "用户没有同意，没有改动。";
export const SESSION_NO_UI = "当前没有确认界面，不能修改，未做改动。";
export const SESSION_SUBAGENT = "子智能体不能改会话设置。";
export const COMPACT_QUEUED = "这一轮结束后压缩，压缩完会接着做。现在先把这一步收尾，不要再开新的工作。";
export const MODEL_CACHE_WARNING = "换模型后，已缓存的上下文要重新计算，下一次请求会按全价计费。";
export const COMPACT_WARNING = "压缩后，较早的对话会变成摘要，不能还原。";
export const THINKING_NOTE = "档位越高，想得越久，用的额度也越多。";
export const MODEL_NO_ACCOUNT = "这个模型没有可用的账号。";
export const COMPACT_CONTINUE_TYPE = "xh_oxherd_continue";
export const COMPACT_CONTINUE = "上下文已经压缩，接着做刚才没做完的事；都做完了就直接说明结果。";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const MAX_USAGE_LINES = 12;
const MAX_MODELS = 30;
const MAX_CANDIDATES = 12;
const KNOWN_PROVIDER_NAMES: Record<string, string> = {
  deepseek: "DeepSeek",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode",
  anthropic: "Claude",
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  google: "Gemini",
  "google-gemini-cli": "Gemini CLI",
  "github-copilot": "GitHub Copilot",
  "google-ai-ultra": "Google AI Ultra",
  "kimi-coding": "Kimi Code",
  "zai-coding-cn": "GLM（智谱）",
  openrouter: "OpenRouter",
  moonshot: "Kimi",
  zai: "GLM（Z.AI）",
  xai: "Grok",
};
const WINDOW_LABELS: Record<string, string> = { rolling: "5 小时", weekly: "本周", monthly: "本月" };

export interface SessionController {
  execute(params: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal): Promise<string>;
  usage(ctx: ExtensionContext, signal?: AbortSignal): Promise<string>;
  models(ctx: ExtensionContext): string;
  reset(): void;
}

interface ModelLike { provider: string; id: string; name?: string; contextWindow?: number }
type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const labelOf = (model: ModelLike): string => `${model.provider}/${model.id}`;

function isModel(value: unknown): value is ModelLike {
  return isRecord(value) && typeof value.provider === "string" && typeof value.id === "string";
}

function inSubagent(): boolean {
  return process.env.PI_SUBAGENT_CHILD === "1" || (process.env.PI_SUBAGENT_PARENT_SESSION?.trim() ?? "") !== "";
}

function usableModels(ctx: ExtensionContext): ModelLike[] {
  const scoped = Array.isArray((ctx as any).scopedModels) ? (ctx as any).scopedModels : [];
  if (scoped.length > 0) {
    return scoped.map((item: any) => (item && isModel(item.model) ? item.model : item)).filter(isModel);
  }
  try {
    const list = (ctx as any).modelRegistry?.getAvailable?.();
    return Array.isArray(list) ? list.filter(isModel) : [];
  } catch {
    return [];
  }
}

function formatWan(value: unknown): string {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  if (n <= 0) return "未知";
  if (n < 10_000) return String(Math.round(n));
  const w = Math.round(n / 1_000) / 10;
  return `${Number.isInteger(w) ? String(w) : w.toFixed(1)} 万`;
}

function formatModel(model: ModelLike): string {
  const name = typeof model.name === "string" && model.name.trim() !== "" ? model.name.trim() : model.id;
  return `${labelOf(model)}（${name}，上下文 ${formatWan(model.contextWindow)}）`;
}

function contextLine(usage: any): string {
  if (!isRecord(usage) || !(Number(usage.contextWindow) > 0)) return "上下文 暂时读不到";
  const windowText = formatWan(usage.contextWindow);
  if (usage.tokens === null || usage.tokens === undefined) return `上下文 未知 / ${windowText}`;
  const percent = typeof usage.percent === "number" && Number.isFinite(usage.percent)
    ? Math.round(usage.percent)
    : Math.round((Number(usage.tokens) / Number(usage.contextWindow)) * 100);
  return `上下文 ${formatWan(usage.tokens)} / ${windowText}（${percent}%）`;
}

function currentUsageLine(ctx: ExtensionContext): string {
  try {
    return contextLine((ctx as any).getContextUsage?.());
  } catch {
    return "上下文 暂时读不到";
  }
}

function resetText(resetsAt: unknown, now: number): string {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return "重置时间未知";
  const diff = resetsAt - now;
  if (diff < -60_000) return "已过重置时间";
  if (diff <= 60_000) return "即将重置";
  const date = new Date(resetsAt);
  const clock = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  if (diff < 24 * 3_600_000) return `${clock} 重置`;
  if (diff < 7 * 24 * 3_600_000) return `周${["日", "一", "二", "三", "四", "五", "六"][date.getDay()]} ${clock} 重置`;
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${clock} 重置`;
}

function accountName(api: Json): string {
  const name = typeof api.name === "string" ? api.name.trim() : "";
  if (name !== "") return name;
  const id = String(api.id ?? "");
  return KNOWN_PROVIDER_NAMES[id] ?? id;
}

function accountLine(api: Json, now: number): string {
  const name = accountName(api);
  const stale = typeof api.staleReason === "string" && api.staleReason.trim() !== "" ? `；更新失败：${api.staleReason.trim()}` : "";
  if (api.kind === "window" && Array.isArray(api.windows) && api.windows.length > 0) {
    const parts = api.windows.filter(isRecord).map((w) => {
      const label = (typeof w.label === "string" && w.label.trim() !== "" ? w.label.trim() : undefined)
        ?? WINDOW_LABELS[String(w.id ?? "")]
        ?? (typeof w.short === "string" && w.short.trim() !== "" ? w.short.trim() : String(w.id ?? ""));
      const raw = Number(w.percent);
      const percent = Math.max(0, Math.min(100, Number.isFinite(raw) ? Math.round(raw) : 0));
      return `${label} 已用 ${percent}%，${resetText(w.resetsAt, now)}`;
    });
    if (parts.length > 0) return `${name} ${parts.join("；")}${stale}`;
  }
  if (api.kind === "window") {
    const note = typeof api.windowNote === "string" && api.windowNote.trim() !== "" ? api.windowNote.trim() : "";
    if (api.windowBlocked === true && typeof api.windowError === "string" && api.windowError.trim() !== "") return `${name} ${api.windowError.trim()}${stale}`;
    if (typeof api.windowError === "string" && api.windowError.trim() !== "") return `${name} 用量查询失败：${api.windowError.trim()}${stale}`;
    if (note !== "") return `${name} ${note}${stale}`;
    return `${name} 暂时无法查询用量${stale}`;
  }
  if (api.kind === "balance" && isRecord(api.balance) && typeof api.balance.amount === "number") {
    const sign = api.balance.currency === "USD" ? "$" : "￥";
    const low = api.balance.available === false ? "，余额不足，调用将失败" : "";
    return `${name} 余额 ${sign}${api.balance.amount.toFixed(2)}${low}${stale}`;
  }
  const spend = isRecord(api.spend) ? api.spend : {};
  const month = (Number(spend.monthUsd) || 0) * 7.2;
  const today = (Number(spend.todayUsd) || 0) * 7.2;
  const budget = typeof api.budgetCny === "number" && api.budgetCny > 0 ? ` / 预算 ￥${api.budgetCny.toFixed(2)}` : "";
  if (api.kind === "balance" && typeof api.balanceError === "string" && api.balanceError.trim() !== "") {
    return `${name} 余额查询失败：${api.balanceError.trim()}；本月 ￥${month.toFixed(2)}，今天 ￥${today.toFixed(2)}${stale}`;
  }
  return `${name} 本月 ￥${month.toFixed(2)}${budget}，今天 ￥${today.toFixed(2)}${stale}`;
}

function readGatewayUrl(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(gatewayFile(), "utf8")) as { url?: unknown } | null;
    if (parsed && typeof parsed.url === "string" && parsed.url !== "") return parsed.url;
  } catch {
    // no running gateway
  }
  return null;
}

type QuotaResult = { ok: true; services: Json[] } | { ok: false; message: string };

function failureLine(message: string): string {
  const clean = message.trim().replace(/[。.!！]+$/, "");
  return clean === "" ? "额度读取失败。" : `额度读取失败：${clean}。`;
}

async function readQuota(signal?: AbortSignal): Promise<QuotaResult> {
  const url = readGatewayUrl();
  if (url === null) return { ok: false, message: NO_WINDOW_MESSAGE };
  let response: Response;
  try {
    response = await fetch(url + "/api/x-harness/quota", { method: "GET", signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, message: "连不上界面服务" };
  }
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, message: "读取额度响应失败" };
  }
  let data: any = null;
  try { data = text === "" ? null : JSON.parse(text); } catch { /* handled below */ }
  if (!response.ok) {
    const reason = isRecord(data) && typeof data.error === "string" && data.error.trim() !== "" ? data.error : `操作没有成功（HTTP ${response.status}）`;
    return { ok: false, message: reason };
  }
  if (!isRecord(data) || !Array.isArray(data.services)) return { ok: false, message: "界面服务返回的内容看不懂" };
  return { ok: true, services: data.services.filter((item): item is Json => isRecord(item) && typeof item.id === "string" && item.id !== "") };
}

function orderCurrentFirst(services: Json[], provider: string | undefined): Json[] {
  if (provider === undefined || provider === "") return services;
  const current = services.filter((service) => service.id === provider);
  if (current.length === 0) return services;
  return [...current, ...services.filter((service) => service.id !== provider)];
}

function notify(ctx: ExtensionContext, message: string, level: "error" | "warning" = "error"): void {
  try {
    (ctx as any).ui?.notify?.(message, level);
  } catch {
    // Notification failure must not escape a callback.
  }
}

function compactFailure(message: string): string {
  const reason = message.trim();
  if (/Nothing to compact/i.test(message)) return `对话内容太少，不用压缩：${reason}`;
  if (/Already compacted/i.test(message)) return `刚刚已经压缩过，没有新的内容可以压缩：${reason}`;
  return message.trim() === "" ? "压缩没有成功：原因未知。" : `压缩没有成功：${message.trim()}`;
}

function canConfirm(ctx: ExtensionContext): boolean {
  return ctx.hasUI === true && typeof (ctx as any).ui?.confirm === "function";
}

export function createSession(pi: ExtensionAPI): SessionController {
  let pending: string | null = null;
  let running = 0;
  let tokenSeq = 0;
  const disposers: Array<() => void> = [];

  const drop = (): void => {
    pending = null;
    running = 0;
    tokenSeq += 1;
  };

  function startCompaction(instructions: string, ctx: ExtensionContext): void {
    const token = ++tokenSeq;
    running = token;
    const done = (): boolean => {
      if (running !== token) return false;
      running = 0;
      return true;
    };
    const fail = (error: unknown): void => {
      if (!done()) return;
      const message = errorText(error);
      if (/cancel(?:led|ed)?/i.test(message)) return;
      notify(ctx, compactFailure(message));
    };
    try {
      (ctx as any).compact({
        customInstructions: instructions,
        onComplete: () => {
          if (!done()) return;
          if ((ctx as any).hasPendingMessages?.() === true) return;
          if (typeof (ctx as any).isIdle === "function" && (ctx as any).isIdle() === false) return;
          try {
            pi.sendMessage({ customType: COMPACT_CONTINUE_TYPE, content: COMPACT_CONTINUE, display: false }, { triggerTurn: true });
          } catch (err) {
            notify(ctx, `压缩完了，但没能接着做：${errorText(err)}`);
          }
        },
        onError: (error: unknown) => fail(error),
      });
    } catch (err) {
      fail(err);
    }
  }

  const subscribe = (name: string, handler: (...args: any[]) => any): void => {
    const off = (pi as any).on?.(name, handler);
    if (typeof off === "function") disposers.push(off);
  };
  const unsubscribeAll = (): void => {
    for (const off of disposers.splice(0).reverse()) { try { off(); } catch { /* already gone */ } }
  };

  subscribe("input", () => drop());
  subscribe("session_start", () => drop());
  subscribe("session_tree", () => drop());
  // A run started by someone else while compaction is busy already takes the next turn.
  subscribe("agent_start", () => {
    if (running !== 0) running = 0;
  });
  subscribe("agent_settled", (event: any, ctx: ExtensionContext) => {
    if (pending === null) return;
    const instructions = pending;
    pending = null;
    if (event?.aborted === true) return;
    startCompaction(instructions, ctx);
  });
  subscribe("session_shutdown", () => {
    drop();
    unsubscribeAll();
  });

  function sameModel(a: ModelLike | undefined, b: ModelLike): boolean {
    return !!a && a.provider === b.provider && a.id === b.id;
  }

  function candidateText(wanted: string, models: ModelLike[], many: boolean): string {
    if (models.length === 0) return many ? `有多个模型符合“${wanted}”，没有改动。` : "没有可换的模型。";
    const head = many
      ? `有多个模型符合“${wanted}”，没有改动。可以写成 provider/id：`
      : `没有找到“${wanted}”这个模型，没有改动。可以换的有：`;
    const lines = models.slice(0, MAX_CANDIDATES).map(formatModel);
    return [head, ...lines].join("\n");
  }

  function resolveModel(ctx: ExtensionContext, raw: string): { kind: "none" | "many"; text: string } | { kind: "one"; model: ModelLike } {
    const wanted = raw.trim();
    const models = usableModels(ctx);
    const exactFull = models.filter((model) => labelOf(model) === wanted);
    if (exactFull.length === 0 && wanted !== "") {
      const exactId = models.filter((model) => model.id === wanted);
      if (exactId.length === 1) return { kind: "one", model: exactId[0] };
      if (exactId.length > 1) return { kind: "many", text: candidateText(wanted, exactId, true) };
      const lower = wanted.toLowerCase();
      const part = models.filter((model) => model.id.toLowerCase().includes(lower) || (model.name ?? "").toLowerCase().includes(lower));
      if (part.length === 1) return { kind: "one", model: part[0] };
      if (part.length > 1) return { kind: "many", text: candidateText(wanted, part, true) };
      return { kind: "none", text: candidateText(wanted, models, false) };
    }
    if (exactFull.length === 1) return { kind: "one", model: exactFull[0] };
    if (exactFull.length > 1) return { kind: "many", text: candidateText(wanted, exactFull, true) };
    return { kind: "none", text: candidateText(wanted, models, false) };
  }

  async function changeModel(value: string, ctx: ExtensionContext): Promise<string> {
    if (value.trim() === "") return "model 要用 value 写模型名。";
    const resolved = resolveModel(ctx, value);
    if (resolved.kind !== "one") return resolved.text;
    const target = resolved.model;
    const current = (ctx as any).model as ModelLike | undefined;
    if (sameModel(current, target)) return `现在用的就是 ${labelOf(target)}，没有改动。`;
    if (!canConfirm(ctx)) return SESSION_NO_UI;
    const from = current ? labelOf(current) : "（没有模型）";
    const to = labelOf(target);
    const approved = await (ctx as any).ui.confirm(`换模型：${from} → ${to}`, MODEL_CACHE_WARNING, { blockedKind: "permission" });
    if (!approved) return SESSION_DECLINED;
    try {
      const ok = await pi.setModel(target as any);
      if (ok === false) return MODEL_NO_ACCOUNT;
    } catch (err) {
      const message = errorText(err);
      return /No API key|No auth|not authenticated/i.test(message) ? MODEL_NO_ACCOUNT : `换模型没有成功：${message}`;
    }
    return `已换成 ${to}。`;
  }

  async function changeThinking(value: string, ctx: ExtensionContext): Promise<string> {
    const level = value.trim().toLowerCase();
    if (!(THINKING_LEVELS as readonly string[]).includes(level)) return "thinking 只能是 off、minimal、low、medium、high、xhigh、max。";
    const before = String(pi.getThinkingLevel?.() ?? (ctx as any).thinkingLevel ?? "off");
    if (before === level) return `思考档位现在就是 ${level}，没有改动。`;
    if (!canConfirm(ctx)) return SESSION_NO_UI;
    const approved = await (ctx as any).ui.confirm(`改思考档位：${before} → ${level}`, THINKING_NOTE, { blockedKind: "permission" });
    if (!approved) return SESSION_DECLINED;
    pi.setThinkingLevel(level as any);
    const after = String(pi.getThinkingLevel?.() ?? (ctx as any).thinkingLevel ?? "off");
    if (after === before) return `思考档位是 ${after}，没有变化。`;
    return `思考档位已设为 ${after}。`;
  }

  async function queueCompact(value: string, ctx: ExtensionContext): Promise<string> {
    if (!canConfirm(ctx)) return SESSION_NO_UI;
    const instructions = value.trim();
    const usage = currentUsageLine(ctx);
    const approved = await (ctx as any).ui.confirm("压缩上下文", `${COMPACT_WARNING}\n${usage}`, { blockedKind: "permission" });
    if (!approved) return SESSION_DECLINED;
    pending = instructions;
    return COMPACT_QUEUED;
  }

  async function rename(value: string): Promise<string> {
    const name = value.trim();
    if (name === "") return "会话名不能为空。";
    if (/[\r\n\u000b\u000c\u0085\u2028\u2029]/.test(name)) return "会话名只能写一行。";
    if (Array.from(name).length > 60) return "会话名不能超过 60 个字。";
    try {
      pi.setSessionName(name);
    } catch (err) {
      return `改名没有成功：${errorText(err)}`;
    }
    return `会话名已改成“${name}”。`;
  }

  async function execute(params: Record<string, unknown>, ctx: ExtensionContext): Promise<string> {
    if (inSubagent()) return SESSION_SUBAGENT;
    const action = typeof params?.action === "string" ? params.action.trim() : "";
    if (!["model", "thinking", "compact", "rename"].includes(action)) return "action 只能是 model、thinking、compact 或 rename。";
    const value = typeof params?.value === "string" ? params.value : "";
    if (action === "model") return changeModel(value, ctx);
    if (action === "thinking") return changeThinking(value, ctx);
    if (action === "compact") return queueCompact(value, ctx);
    return rename(value);
  }

  async function usage(ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
    const lines = [currentUsageLine(ctx)];
    const quota = await readQuota(signal);
    if (!quota.ok) {
      lines.push(failureLine(quota.message));
      return lines.join("\n");
    }
    const provider = (ctx as any).model?.provider;
    const ordered = orderCurrentFirst(quota.services, typeof provider === "string" ? provider : undefined);
    const now = Date.now();
    const accounts = ordered.map((service) => accountLine(service, now));
    const room = MAX_USAGE_LINES - 1;
    if (accounts.length <= room) {
      lines.push(...accounts);
    } else {
      const shown = Math.max(0, room - 1);
      lines.push(...accounts.slice(0, shown), `还有 ${accounts.length - shown} 个账号没有列出。`);
    }
    return lines.join("\n");
  }

  function models(ctx: ExtensionContext): string {
    const level = String(pi.getThinkingLevel?.() ?? (ctx as any).thinkingLevel ?? "off");
    const current = (ctx as any).model as ModelLike | undefined;
    const lines = [current ? `当前：${formatModel(current)}，思考档位 ${level}` : `当前没有模型，思考档位 ${level}`];
    const others = usableModels(ctx).filter((model) => !sameModel(current, model));
    lines.push(...others.slice(0, MAX_MODELS).map(formatModel));
    if (others.length > MAX_MODELS) lines.push(`还有 ${others.length - MAX_MODELS} 个没有列出，直接写名字也能换。`);
    return lines.join("\n");
  }

  return {
    execute,
    usage,
    models,
    reset() {
      drop();
    },
  };
}
