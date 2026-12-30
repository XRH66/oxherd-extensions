// extensions/cua-control/oxherdKitText.ts
// oxherd_kit: the list it prints, masking of secrets, and what an MCP config may contain.

export interface KitSkill {
  id?: string;
  name?: string;
  description?: string;
  scope?: string;
  enabled?: boolean;
  isLinked?: boolean;
  linkedTarget?: string;
  dirPath?: string;
  filePath?: string;
}

export interface KitMcpServer {
  name?: string;
  transport?: string;
  url?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  disabled?: boolean;
  lifecycle?: string;
}

export interface KitSnapshot { skills: KitSkill[]; servers: KitMcpServer[] }

const KIT_MAX_LINES = 60;
export const KIT_MASK = "••••";

function clipAt(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** One line per MCP server or skill, at most 60, then how many were left out. */
export function kitText(data: KitSnapshot, isConnected: (name: string) => boolean): string {
  const lines: string[] = [];
  for (const server of data.servers ?? []) {
    const name = String(server.name ?? "");
    const on = server.disabled === true ? "关" : "开";
    lines.push(`MCP ${name}（${on}，${isConnected(name) ? "已连上" : "没连上"}）`);
  }
  for (const skill of data.skills ?? []) {
    const name = String(skill.name || skill.id || "");
    const on = skill.enabled === false ? "关" : "开";
    const scope = skill.scope === "project" ? "当前项目" : "所有项目";
    const description = String(skill.description ?? "").replace(/\s+/g, " ").trim();
    lines.push(`技能 ${name}（${on}，${scope}）：${clipAt(description, 30)}`);
  }
  if (lines.length === 0) return "还没有装技能和 MCP。";
  const left = lines.length - KIT_MAX_LINES;
  return lines.slice(0, KIT_MAX_LINES).join("\n") + (left > 0 ? `\n还有 ${left} 个没有列出。` : "");
}

export const SENSITIVE_KEY_RE = /(key|token|secret|password|auth|cookie)/i;
export const SENSITIVE_FLAG_RE = /^--?[A-Za-z0-9_-]*(key|token|secret|password|auth|cookie)[A-Za-z0-9_-]*$/i;
export const SENSITIVE_FLAG_VALUE_RE = /^(--?[A-Za-z0-9_-]*(?:key|token|secret|password|auth|cookie)[A-Za-z0-9_-]*=)(.+)$/i;
const SENSITIVE_QUERY_RE = /([?&][^=&#]*(?:key|token|secret|password|auth|cookie)[^=&#]*=)([^&#]*)/gi;
const URL_PASSWORD_RE = /^([a-z][a-z0-9+.-]*:\/\/[^/@:]*:)([^/@]+)(@)/i;

const isRecordValue = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Gateway snapshots already mask secrets with eight or more bullets; dialogs always show four. */
export function normalizeMask(text: string): string {
  return text.replace(/•{4,}/g, KIT_MASK);
}

export function maskArgs(args: unknown[]): string[] {
  return args.map((arg, index) => {
    const text = String(arg);
    const inline = SENSITIVE_FLAG_VALUE_RE.exec(text);
    if (inline) return inline[1] + KIT_MASK;
    const previous = args[index - 1];
    return previous !== undefined && SENSITIVE_FLAG_RE.test(String(previous)) && !text.startsWith("-") ? KIT_MASK : text;
  });
}

export function maskUrl(raw: unknown): string {
  let url = String(raw ?? "");
  url = url.replace(SENSITIVE_QUERY_RE, (_match, name) => name + KIT_MASK);
  url = url.replace(URL_PASSWORD_RE, (_match, before, _password, at) => before + KIT_MASK + at);
  return normalizeMask(url);
}

export function flaggedArgValues(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const inline = SENSITIVE_FLAG_VALUE_RE.exec(args[i]);
    if (inline) { values.push(inline[2]); continue; }
    if (i > 0 && SENSITIVE_FLAG_RE.test(args[i - 1]) && !args[i].startsWith("-")) values.push(args[i]);
  }
  return values;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function urlSecretValues(url: string): string[] {
  const values: string[] = [];
  const auth = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i.exec(url)?.[1];
  if (auth !== undefined) {
    const colon = auth.indexOf(":");
    if (colon !== -1) values.push(safeDecode(auth.slice(colon + 1)));
  }
  const start = url.indexOf("?");
  if (start !== -1) {
    const query = url.slice(start + 1).split("#")[0];
    for (const part of query.split("&")) {
      const eq = part.indexOf("=");
      if (eq === -1) continue;
      if (SENSITIVE_KEY_RE.test(safeDecode(part.slice(0, eq)))) values.push(safeDecode(part.slice(eq + 1)));
    }
  }
  return values;
}

export function secretValues(config: Record<string, unknown>): string[] {
  const values: string[] = [];
  if (isRecordValue(config.env)) for (const [k, v] of Object.entries(config.env)) if (typeof v === "string" && SENSITIVE_KEY_RE.test(k)) values.push(v);
  if (isRecordValue(config.headers)) for (const [k, v] of Object.entries(config.headers)) if (typeof v === "string" && SENSITIVE_KEY_RE.test(k)) values.push(v);
  if (Array.isArray(config.args)) values.push(...flaggedArgValues(config.args.filter((x): x is string => typeof x === "string")));
  if (typeof config.url === "string") values.push(...urlSecretValues(config.url));
  return [...new Set(values.filter((v) => v.length > 0))].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, config: Record<string, unknown>): string {
  let out = normalizeMask(String(text));
  for (const value of secretValues(config)) out = out.split(value).join(KIT_MASK);
  return out;
}

export function isPlaceholder(raw: unknown): boolean {
  let value = String(raw ?? "").trim();
  value = value.replace(/^Bearer\s+/i, "").trim();
  if (value === "") return true;
  if (/^<[^<>]*>$/.test(value) || /^\$\{[^}]*\}$/.test(value)) return true;
  if (/^YOUR_/i.test(value) || /^xxx+$/i.test(value) || /^your-/i.test(value)) return true;
  return false;
}

/** 还没填的密钥叫什么：环境变量和请求头用它们的名字，写在命令和网址里的统称。 */
export function missingSecrets(config: Record<string, unknown>): string[] {
  const missing: string[] = [];
  for (const group of [config.env, config.headers]) {
    if (!isRecordValue(group)) continue;
    for (const [key, value] of Object.entries(group)) if (SENSITIVE_KEY_RE.test(key) && typeof value === "string" && isPlaceholder(value)) missing.push(key);
  }
  if (Array.isArray(config.args) && flaggedArgValues(config.args.filter((x): x is string => typeof x === "string")).some(isPlaceholder)) missing.push("命令里的密钥");
  if (typeof config.url === "string" && urlSecretValues(config.url).some(isPlaceholder)) missing.push("网址里的密钥");
  return missing;
}

function quotePart(value: string): string {
  if (value === "") return '""';
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

/** Full command line with secret arguments masked. */
export function commandLine(command: unknown, args: unknown[]): string {
  const masked = maskArgs(args);
  return normalizeMask([String(command ?? ""), ...masked].map(quotePart).join(" "));
}

export type McpConfigCheck =
  | { ok: true; kind: "http" | "stdio"; config: Record<string, unknown> }
  | { ok: false; message: string };

/** Only command/args/env/cwd or url/headers/type are accepted from the agent. */
export function validateMcpConfig(raw: unknown): McpConfigCheck {
  if (!isRecordValue(raw)) return { ok: false, message: 'config 必须是对象，例如 {"command":"npx","args":["-y","server"]}。' };
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const commandText = typeof raw.command === "string" ? raw.command.trim() : "";
  const http = url !== "" && !(typeof raw.command === "string" && raw.command.trim() !== "");
  const allowed = http ? new Set(["url", "headers", "type"]) : new Set(["command", "args", "env", "cwd"]);
  const bad = Object.keys(raw).filter((key) => !allowed.has(key));
  if (bad.length > 0) {
    return { ok: false, message: `config 里有不支持的项：${bad.join("、")}。只取 command、args、env、cwd 或 url、headers、type。` };
  }
  if (http) {
    if (!/^https?:\/\/[^/\s]+/i.test(url)) return { ok: false, message: "请填写以 http:// 或 https:// 开头的 MCP 地址。" };
    if (raw.headers !== undefined && (!isRecordValue(raw.headers) || Object.values(raw.headers).some((v) => typeof v !== "string"))) {
      return { ok: false, message: "headers 要是名和值都是字符串的对象。" };
    }
    if (raw.type !== undefined && (typeof raw.type !== "string" || !["http", "sse", "streamable-http"].includes(raw.type))) {
      return { ok: false, message: "type 只能是 http、sse 或 streamable-http。" };
    }
    return { ok: true, kind: "http", config: { ...raw, url } };
  }
  if (commandText === "") return { ok: false, message: "command 不能为空。" };
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((v) => typeof v !== "string"))) {
    return { ok: false, message: "args 必须是字符串数组。" };
  }
  if (raw.env !== undefined && (!isRecordValue(raw.env) || Object.values(raw.env).some((v) => typeof v !== "string"))) {
    return { ok: false, message: "env 要是名和值都是字符串的对象。" };
  }
  if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || raw.cwd.trim() === "")) {
    return { ok: false, message: "cwd 必须是非空字符串。" };
  }
  return { ok: true, kind: "stdio", config: { ...raw, command: commandText } };
}
