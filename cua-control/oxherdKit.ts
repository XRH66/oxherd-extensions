// extensions/cua-control/oxherdKit.ts
// oxherd_kit: install, switch and remove skills and MCP servers through the gateway's configuration endpoints.
// Every change is confirmed by the user first; secret values never appear in a dialog or an answer.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { call, gatewayFile, NO_WINDOW_MESSAGE, sessionOf, type Outcome } from "./oxherdGateway.ts";
import { commandLine, maskUrl, missingSecrets, redactSecrets, validateMcpConfig, type KitMcpServer, type KitSkill, type KitSnapshot } from "./oxherdKitText.ts";

export const KIT_DESCRIPTION = "装、开关、移除技能和 MCP，每次都会先请用户确认。action：add_skill（from 填含 SKILL.md 的文件夹）、add_mcp（name 和 config，config 是 mcpServers 里的一项）、on、off、remove。";
export const KIT_PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["add_skill", "add_mcp", "on", "off", "remove"] },
    name: { type: "string", description: "重名时写成 skill:名字 或 mcp:名字" },
    from: { type: "string" },
    config: { type: "object" },
    scope: { type: "string", enum: ["global", "project"], description: "只用于技能" },
  },
  required: ["action"],
};
export const KIT_DECLINED = "用户没有同意，没有改动。";
export const KIT_NO_UI = "当前没有确认界面，不能修改，未做改动。";
export const kitNeedsSecret = (names: string[]): string => `已存好，还没启用：缺 ${names.join("、")}。请用户在 MCP 页填好并打开；填好之前用不了。`;
export const KIT_SIGN_IN = "需要登录，用 mcp_connect 连接它，登录页会开在右栏。";
const POLL_MS = 50;
const DEFAULT_CONNECT_MS = 15_000;
const SIGN_IN_GRACE_MS = 2_000;
const CUT_OFF_MESSAGE = "操作途中和 Oxherd 断开了，不确定做完没有。先用 oxherd_look kit 看一眼再继续。";

export interface KitOptions { connectMs?: number }
export interface KitController {
  execute(params: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal): Promise<string>;
  snapshot(cwd: string, signal?: AbortSignal): Promise<Outcome<KitSnapshot>>;
  isConnected(name: string, known?: ReadonlySet<string>): boolean;
  reset(): void;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function readGatewayUrl(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(gatewayFile(), "utf8")) as { url?: unknown } | null;
    if (parsed && typeof parsed.url === "string" && parsed.url !== "") return parsed.url;
  } catch {
    /* no running gateway */
  }
  return null;
}

type ApiResult = { ok: true; data: any } | { ok: false; message: string };

async function api(method: string, pathname: string, body: unknown, signal?: AbortSignal): Promise<ApiResult> {
  const url = readGatewayUrl();
  if (url === null) return { ok: false, message: NO_WINDOW_MESSAGE };
  let response: Response;
  try {
    response = await fetch(url + pathname, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    return { ok: false, message: method === "GET" ? NO_WINDOW_MESSAGE : CUT_OFF_MESSAGE };
  }
  const text = await response.text();
  let data: any = null;
  try { data = text === "" ? null : JSON.parse(text); } catch { /* handled below */ }
  if (!response.ok) {
    const message = isRecord(data) && typeof data.error === "string" && data.error !== "" ? data.error : `操作没有成功（HTTP ${response.status}）。`;
    return { ok: false, message };
  }
  if (data === null || typeof data !== "object") return { ok: false, message: "界面服务返回的内容看不懂。" };
  return { ok: true, data };
}

function localAgentDir(): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  return path.join(os.homedir(), ".pi", "agent");
}

function readJsonLoose(file: string): Json | undefined {
  try {
    const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g, (part) => (part[0] === '"' ? part : " "));
    const parsed = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function readEntry(name: string, file: string): Json | undefined {
  const data = readJsonLoose(file);
  const servers = data && isRecord(data.mcpServers) ? data.mcpServers : undefined;
  const entry = servers && servers[name];
  if (!isRecord(entry)) return undefined;
  const { enabled: _enabled, disabled: _disabled, ...rest } = entry;
  return rest;
}

function readServerNames(file: string): string[] {
  const data = readJsonLoose(file);
  if (!data || !isRecord(data.mcpServers)) return [];
  return Object.entries(data.mcpServers).filter(([, value]) => isRecord(value)).map(([name]) => name);
}

function stripKindPrefix(value: string, prefix: "skill" | "mcp"): string {
  const lower = value.toLowerCase();
  return lower.startsWith(prefix + ":") ? value.slice(prefix.length + 1).trim() : value;
}

/** 确认框里只写环境变量和请求头的名字，不写值。 */
function secretKeyLines(config: { env?: unknown; headers?: unknown }): string[] {
  const line = (label: string, group: unknown): string[] => isRecord(group) && Object.keys(group).length > 0 ? [`${label}：${Object.keys(group).join("、")}`] : [];
  return [...line("环境变量", config.env), ...line("请求头", config.headers)];
}

function formatToolList(names: string[]): string {
  const shown = names.slice(0, 15).join("、");
  return names.length > 15 ? `${shown} 等 ${names.length} 个` : shown;
}

/** mcp.json may say `auth: { type: "oauth" }`; Pi keeps `auth` for its own providers and takes sign-in servers as `oauth`. */
function registrable(config: Json): Json {
  const { auth, ...rest } = config;
  const signIn = isRecord(auth) && auth.provider === undefined;
  return { ...rest, ...(signIn ? { oauth: auth } : auth === undefined ? {} : { auth }), lifecycle: "eager" };
}

/** A web MCP server that answers 401 or 403 and was not given a key of its own has to be signed in to. */
async function wantsSignIn(config: Json, signal?: AbortSignal): Promise<boolean> {
  if (typeof config.url !== "string") return false;
  const headers = isRecord(config.headers) ? (config.headers as Record<string, string>) : {};
  if (Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_500);
  const onAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "oxherd-kit", version: "1" } } }),
      signal: controller.signal,
    });
    try { await response.body?.cancel(); } catch { /* empty body */ }
    return response.status === 401 || response.status === 403;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export function createKit(pi: ExtensionAPI, options: KitOptions = {}): KitController {
  const connectMs = typeof options.connectMs === "number" ? options.connectMs : DEFAULT_CONNECT_MS;
  let owned = new Map<string, string>();
  let sessionAdded = new Set<string>();
  let initialNames: Set<string> | null = null;

  function baseline(cwd: string): Set<string> {
    if (initialNames !== null) return initialNames;
    const names = new Set<string>();
    const files = [path.join(localAgentDir(), "mcp.json")];
    if (cwd !== "") files.push(path.join(cwd, ".pi", "mcp.json"));
    for (const file of files) for (const name of readServerNames(file)) if (!sessionAdded.has(name)) names.add(name);
    initialNames = names;
    return names;
  }

  function toolNamesFor(serverName: string): string[] {
    const prefix = new RegExp(`^mcp_{1,2}${serverName.replace(/[^A-Za-z0-9_]/g, "_")}_`);
    const all = (pi as any).getAllTools?.() ?? [];
    const list: any[] = Array.isArray(all) ? all : [];
    return list.filter((tool) => tool && typeof tool.name === "string" && prefix.test(tool.name) && tool.exposure !== "hidden").map((tool) => tool.name as string);
  }

  function isConnected(name: string, known?: ReadonlySet<string>): boolean {
    const candidates: string[] = [];
    const mine = owned.get(name);
    if (mine !== undefined) candidates.push(mine);
    candidates.push(name);
    if (mine === undefined && !(known && known.has(`${name}_now`))) candidates.push(`${name}_now`);
    return candidates.some((candidate) => toolNamesFor(candidate).length > 0);
  }

  /** 等它的工具出现。用登录方式的同时探一下现在登没登：没登又过了几秒还没连上（可能存着登录信息），就不再等。 */
  async function waitForTools(regName: string, config: Json, signal?: AbortSignal): Promise<string[] | "sign-in" | null> {
    const started = Date.now();
    const deadline = started + connectMs;
    let signIn = false;
    if (isRecord(config.auth) || isRecord(config.oauth)) void wantsSignIn(config, signal).then((answer) => { signIn = answer; });
    for (;;) {
      signal?.throwIfAborted();
      const names = toolNamesFor(regName);
      if (names.length > 0) return names;
      if (signIn && Date.now() - started >= SIGN_IN_GRACE_MS) return "sign-in";
      if (Date.now() >= deadline) return signIn ? "sign-in" : null;
      await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())), undefined, signal ? { signal } : undefined);
    }
  }

  async function loadSkills(cwd: string, signal?: AbortSignal): Promise<{ ok: true; skills: KitSkill[] } | { ok: false; message: string }> {
    const res = await api("GET", "/api/x-harness/skills?workspacePath=" + encodeURIComponent(cwd), undefined, signal);
    if (!res.ok) return { ok: false, message: res.message };
    const skills = res.data.skills;
    if (!Array.isArray(skills)) return { ok: false, message: "界面服务返回的内容看不懂。" };
    return { ok: true, skills: skills.filter(isRecord) as unknown as KitSkill[] };
  }

  async function loadMcp(signal?: AbortSignal): Promise<{ ok: true; servers: KitMcpServer[] } | { ok: false; message: string }> {
    const res = await api("GET", "/api/x-harness/mcp-config", undefined, signal);
    if (!res.ok) return { ok: false, message: res.message };
    const servers = res.data.servers;
    if (!Array.isArray(servers)) return { ok: false, message: "界面服务返回的内容看不懂。" };
    return { ok: true, servers: servers.filter(isRecord) as unknown as KitMcpServer[] };
  }

  async function snapshot(cwd: string, signal?: AbortSignal): Promise<Outcome<KitSnapshot>> {
    const [skills, mcp] = await Promise.all([loadSkills(cwd, signal), loadMcp(signal)]);
    if (!skills.ok) return { ok: false, error: { code: "gateway", message: skills.message } };
    if (!mcp.ok) return { ok: false, error: { code: "gateway", message: mcp.message } };
    return { ok: true, data: { skills: skills.skills, servers: mcp.servers } };
  }

  function sameSkill(skill: KitSkill, wanted: string): boolean {
    return String(skill.id ?? "") === wanted || String(skill.name ?? "") === wanted;
  }

  function sameSkillLoose(skill: KitSkill, wanted: string): boolean {
    const lower = wanted.toLowerCase();
    return String(skill.id ?? "").toLowerCase() === lower || String(skill.name ?? "").toLowerCase() === lower;
  }

  function matchSkills(skills: KitSkill[], wanted: string, scope?: "global" | "project"): KitSkill[] {
    const inScope = scope === undefined ? skills : skills.filter((skill) => (skill.scope === "project" ? "project" : "global") === scope);
    const exact = inScope.filter((skill) => sameSkill(skill, wanted));
    return exact.length > 0 ? exact : inScope.filter((skill) => sameSkillLoose(skill, wanted));
  }

  function matchServers(servers: KitMcpServer[], wanted: string): KitMcpServer[] {
    const exact = servers.filter((server) => String(server.name ?? "") === wanted);
    return exact.length > 0 ? exact : servers.filter((server) => String(server.name ?? "").toLowerCase() === wanted.toLowerCase());
  }

  type Target = { kind: "skill"; skill: KitSkill } | { kind: "mcp"; server: KitMcpServer };

  async function resolveTarget(params: Record<string, unknown>, cwd: string, signal?: AbortSignal): Promise<{ ok: true; target: Target } | { ok: false; message: string }> {
    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    if (rawName === "") return { ok: false, message: "name 不能为空。" };
    const prefixed = /^(skill|mcp):(.*)$/i.exec(rawName);
    const kind = prefixed ? (prefixed[1].toLowerCase() as "skill" | "mcp") : undefined;
    const wanted = prefixed ? prefixed[2].trim() : rawName;
    if (wanted === "") return { ok: false, message: "name 不能为空。" };
    let scope: "global" | "project" | undefined;
    if (kind !== "mcp" && params.scope !== undefined) {
      if (params.scope !== "global" && params.scope !== "project") return { ok: false, message: "scope 只能是 global 或 project。" };
      scope = params.scope;
    }
    if (kind === "mcp") {
      const mcp = await loadMcp(signal);
      if (!mcp.ok) return { ok: false, message: mcp.message };
      const found = matchServers(mcp.servers, wanted);
      if (found.length === 0) return { ok: false, message: `没有找到 MCP“${wanted}”。` };
      if (found.length > 1) return { ok: false, message: `有多个 MCP 叫“${wanted}”。` };
      return { ok: true, target: { kind: "mcp", server: found[0] } };
    }
    if (kind === "skill") {
      const skills = await loadSkills(cwd, signal);
      if (!skills.ok) return { ok: false, message: skills.message };
      const found = matchSkills(skills.skills, wanted, scope);
      if (found.length === 0) return { ok: false, message: `没有找到技能“${wanted}”。` };
      if (found.length > 1) return { ok: false, message: `有多个技能叫“${wanted}”，请用 scope 指定 global 或 project。` };
      return { ok: true, target: { kind: "skill", skill: found[0] } };
    }
    const [skills, mcp] = await Promise.all([loadSkills(cwd, signal), loadMcp(signal)]);
    if (!skills.ok) return { ok: false, message: skills.message };
    if (!mcp.ok) return { ok: false, message: mcp.message };
    const skillFound = matchSkills(skills.skills, wanted, scope);
    const mcpFound = matchServers(mcp.servers, wanted);
    if (skillFound.length > 0 && mcpFound.length > 0) {
      return { ok: false, message: `“${wanted}”既是技能又是 MCP，请写成 skill:${wanted} 或 mcp:${wanted}。` };
    }
    if (skillFound.length > 0) {
      if (skillFound.length > 1) return { ok: false, message: `有多个技能叫“${wanted}”，请用 scope 指定 global 或 project。` };
      return { ok: true, target: { kind: "skill", skill: skillFound[0] } };
    }
    if (mcpFound.length > 0) {
      if (mcpFound.length > 1) return { ok: false, message: `有多个 MCP 叫“${wanted}”。` };
      return { ok: true, target: { kind: "mcp", server: mcpFound[0] } };
    }
    return { ok: false, message: `没有找到“${wanted}”这个技能或 MCP。` };
  }

  async function addSkill(params: Record<string, unknown>, ctx: ExtensionContext, cwd: string, signal?: AbortSignal): Promise<string> {
    const from = typeof params.from === "string" ? params.from.trim() : "";
    if (from === "") return "add_skill 要用 from 填含 SKILL.md 的文件夹。";
    const scope = params.scope === undefined ? "global" : params.scope;
    if (scope !== "global" && scope !== "project") return "scope 只能是 global 或 project。";
    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    const wantedId = stripKindPrefix(rawName, "skill");
    const query = "?workspacePath=" + encodeURIComponent(cwd);
    const checkBody: Json = { sourceDir: from, scope, check: true };
    if (wantedId !== "") checkBody.id = wantedId;
    const checked = await api("POST", "/api/x-harness/skills/copy" + query, checkBody, signal);
    if (!checked.ok) return checked.message;
    const data = checked.data;
    const id = typeof data.id === "string" && data.id !== "" ? data.id : wantedId;
    const name = typeof data.name === "string" && data.name !== "" ? data.name : id;
    const files = Number(data.files) || 0;
    const bytes = Number(data.bytes) || 0;
    const runnable: string[] = Array.isArray(data.runnable) ? data.runnable.filter((x: unknown): x is string => typeof x === "string") : [];
    const runnableText = runnable.length === 0 ? "无" : runnable.slice(0, 8).join("、") + (runnable.length > 8 ? ` 等 ${runnable.length} 个` : "");
    const scopeLabel = scope === "project" ? "当前项目" : "所有项目";
    const nameLine = name !== id ? `${name}（ID：${id}）` : name;
    const body = [`名字：${nameLine}`, `范围：${scopeLabel}`, `来源文件夹：${from}`, `文件：${files} 个，共 ${bytes < 1024 ? `${bytes} 字节` : bytes < 1024 ** 2 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`}`, `可运行的文件：${runnableText}`].join("\n");
    const approved = await ctx.ui.confirm(`安装技能：${name}`, body, { blockedKind: "permission" });
    if (!approved) return KIT_DECLINED;
    const copied = await api("POST", "/api/x-harness/skills/copy" + query, { sourceDir: from, id, scope }, signal);
    if (!copied.ok) return copied.message;
    const file = copied.data.installed && typeof copied.data.installed.file === "string" ? copied.data.installed.file : "";
    if (file === "") return "技能复制完了，但没有拿到 SKILL.md 的路径。";
    return `已装好技能“${name}”：${file}\n现在读这个文件就能用；新会话会自动带上。`;
  }

  async function addMcp(params: Record<string, unknown>, ctx: ExtensionContext, cwd: string, signal?: AbortSignal): Promise<string> {
    const rawName = typeof params.name === "string" ? params.name.trim() : "";
    const name = stripKindPrefix(rawName, "mcp");
    if (name === "") return "add_mcp 要填 name。";
    const checked = validateMcpConfig(params.config);
    if (!checked.ok) return checked.message;
    let config = checked.config;
    const http = checked.kind === "http";
    const missing = missingSecrets(config);
    const placeholder = missing.length > 0;
    const existing = await loadMcp(signal);
    if (!existing.ok) return existing.message;
    if (existing.servers.some((server) => String(server.name ?? "").toLowerCase() === name.toLowerCase())) return `已经有叫“${name}”的 MCP，没有改动。可以换个名字，或先移除原来的。`;
    const initial = baseline(cwd);
    const lines = [`名字：${name}`];
    if (http) lines.push(`地址：${maskUrl(config.url)}`);
    else lines.push(`命令：${commandLine(config.command, Array.isArray(config.args) ? config.args : [])}`);
    if (typeof config.cwd === "string") lines.push(`运行位置：${config.cwd}`);
    lines.push(...secretKeyLines(config));
    if (placeholder) lines.push(`还缺：${missing.join("、")}。先存好并保持关闭，您在 MCP 页填好后再打开。`);
    const approved = await ctx.ui.confirm(`安装 MCP：${name}`, lines.join("\n"), { blockedKind: "permission" });
    if (!approved) return KIT_DECLINED;
    // The MCP client opens the sign-in page only for servers whose config says so; without it, mcp_connect just retries until it gives up.
    if (http && !placeholder && await wantsSignIn(config, signal)) config = { ...config, oauth: {} };
    const entry: Json = { ...config, lifecycle: "eager" };
    if (placeholder) entry.enabled = false;
    const saved = await api("POST", "/api/x-harness/mcp-config/import-json", { json: { mcpServers: { [name]: entry } } }, signal);
    if (!saved.ok) return saved.message;
    sessionAdded.add(name);
    if (placeholder) {
      await call("show", { panel: "mcp" }, { session: sessionOf(ctx), need: "any", signal, timeoutMs: 20_000 });
      return kitNeedsSecret(missing);
    }
    const regName = initial.has(name) ? `${name}_now` : name;
    try {
      (pi as any).registerMcpServer(regName, registrable(config));
    } catch (err) {
      return `已装好，但这个会话没有连上：${redactSecrets(errorText(err), config)}。新会话会再试一次。`;
    }
    owned.set(name, regName);
    const tools = await waitForTools(regName, config, signal);
    if (tools === "sign-in") return KIT_SIGN_IN;
    if (tools !== null) return `已装好，连上了 MCP “${name}”：${formatToolList(tools)}。`;
    return "已装好，但这个会话没有连上：连接超时。新会话会再试一次。";
  }

  /** 关掉或移除以后：这个会话里现连的马上断开；开会话时就在的断不开，要说清楚。 */
  function afterMcpGone(verb: "关闭" | "移除", name: string, cwd: string): string {
    const regName = owned.get(name);
    if (regName !== undefined) {
      owned.delete(name);
      try { (pi as any).unregisterMcpServer(regName); } catch { /* Pi dropped it already */ }
      return `已${verb} MCP “${name}”，这个会话里也断开了。`;
    }
    return `已${verb} MCP “${name}”。${baseline(cwd).has(name) ? "这个会话是带着它打开的，要重新打开会话才会断开。" : ""}`;
  }

  async function changeSkill(action: "on" | "off" | "remove", skill: KitSkill, ctx: ExtensionContext, cwd: string, signal?: AbortSignal): Promise<string> {
    const name = String(skill.name || skill.id || "");
    const scope = skill.scope === "project" ? "project" : "global";
    const scopeLabel = scope === "project" ? "当前项目" : "所有项目";
    const verb = action === "on" ? "开启" : action === "off" ? "关闭" : "移除";
    const lines = [`操作：${verb}技能`, `名字：${name}`, `范围：${scopeLabel}`];
    if (skill.dirPath) lines.push(`位置：${skill.dirPath}`);
    if (action === "remove") {
      if (skill.isLinked) {
        lines.push("只去掉链接，原文件夹不动。");
        if (skill.linkedTarget) lines.push(`链接目标：${skill.linkedTarget}`);
      } else {
        lines.push("会删除这个技能的文件，删了不能恢复。");
      }
    } else if (skill.isLinked) {
      lines.push("这是共享链接，原文件夹不会改动。");
    }
    const approved = await ctx.ui.confirm(`${verb}技能：${name}`, lines.join("\n"), { blockedKind: "permission" });
    if (!approved) return KIT_DECLINED;
    const url = `/api/x-harness/skills/${scope}/${encodeURIComponent(String(skill.id))}?workspacePath=${encodeURIComponent(cwd)}`;
    const result = action === "remove" ? await api("DELETE", url, undefined, signal) : await api("PUT", url, { enabled: action === "on" }, signal);
    if (!result.ok) return result.message;
    if (action === "on") return `已开启技能“${name}”。`;
    if (action === "off") return `已关闭技能“${name}”。`;
    return skill.isLinked ? `已移除技能“${name}”。只去掉了链接，原文件夹没动。` : `已移除技能“${name}”。`;
  }

  function mcpForm(server: KitMcpServer, disabled: boolean, enable: boolean): Json {
    const http = server.transport === "http" || (server.transport !== "stdio" && typeof server.url === "string" && server.url !== "" && !server.command);
    const form: Json = http
      ? { transport: "http", url: server.url ?? "", headers: isRecord(server.headers) ? server.headers : {}, disabled }
      : { transport: "stdio", command: server.command ?? "", args: Array.isArray(server.args) ? server.args : [], env: isRecord(server.env) ? server.env : {}, disabled };
    if (enable) form.lifecycle = "eager";
    return form;
  }

  async function changeMcp(action: "on" | "off" | "remove", server: KitMcpServer, ctx: ExtensionContext, cwd: string, signal?: AbortSignal): Promise<string> {
    const name = String(server.name ?? "");
    const initial = baseline(cwd);
    const http = server.transport === "http" || (server.transport !== "stdio" && typeof server.url === "string" && server.url !== "" && !server.command);
    const verb = action === "on" ? "开启" : action === "off" ? "关闭" : "移除";
    const lines = [`操作：${verb} MCP`, `名字：${name}`];
    if (http) lines.push(`地址：${maskUrl(server.url ?? "")}`);
    else lines.push(`命令：${commandLine(server.command, Array.isArray(server.args) ? server.args : [])}`);
    lines.push(...secretKeyLines(server));
    const approved = await ctx.ui.confirm(`${verb} MCP：${name}`, lines.join("\n"), { blockedKind: "permission" });
    if (!approved) return KIT_DECLINED;
    const base = `/api/x-harness/mcp-config/${encodeURIComponent(name)}`;
    if (action === "remove") {
      const removed = await api("DELETE", base, undefined, signal);
      if (!removed.ok) return removed.message;
      return afterMcpGone("移除", name, cwd);
    }
    const result = await api("PUT", base, mcpForm(server, action === "off", action === "on"), signal);
    if (!result.ok) return result.message;
    if (action === "off") return afterMcpGone("关闭", name, cwd);
    if (!owned.has(name) && toolNamesFor(name).length > 0) {
      return `已开启 MCP “${name}”，本会话已连上：${formatToolList(toolNamesFor(name))}。`;
    }
    const regName = owned.get(name) ?? (initial.has(name) ? `${name}_now` : name);
    let raw: Json | undefined;
    if (!owned.has(name)) {
      const mcpPath = isRecord(result.data) && typeof result.data.mcpPath === "string" && result.data.mcpPath !== "" ? result.data.mcpPath : path.join(localAgentDir(), "mcp.json");
      raw = readEntry(name, mcpPath);
      if (!raw) return `已开启 MCP “${name}”，但本会话没有连上：没有读到配置。新会话会再试一次。`;
      try {
        (pi as any).registerMcpServer(regName, registrable(raw));
      } catch (err) {
        return `已开启 MCP “${name}”，但本会话没有连上：${redactSecrets(errorText(err), raw)}。新会话会再试一次。`;
      }
      owned.set(name, regName);
    }
    const tools = await waitForTools(regName, raw ?? {}, signal);
    if (tools === "sign-in") return `已开启 MCP “${name}”，但${KIT_SIGN_IN}`;
    if (tools !== null) return `已开启 MCP “${name}”，本会话已连上：${formatToolList(tools)}。`;
    return `已开启 MCP “${name}”，但这个会话没有连上：连接超时。新会话会再试一次。`;
  }

  async function execute(params: Record<string, unknown>, ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
    const action = typeof params.action === "string" ? params.action.trim() : "";
    if (!["add_skill", "add_mcp", "on", "off", "remove"].includes(action)) {
      return "action 只能是 add_skill、add_mcp、on、off、remove。";
    }
    if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return KIT_NO_UI;
    const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
    if (action === "add_skill") return addSkill(params, ctx, cwd, signal);
    if (action === "add_mcp") return addMcp(params, ctx, cwd, signal);
    const resolved = await resolveTarget(params, cwd, signal);
    if (!resolved.ok) return resolved.message;
    if (resolved.target.kind === "skill") return changeSkill(action as "on" | "off" | "remove", resolved.target.skill, ctx, cwd, signal);
    return changeMcp(action as "on" | "off" | "remove", resolved.target.server, ctx, cwd, signal);
  }

  return {
    execute,
    snapshot,
    isConnected,
    reset() {
      owned = new Map();
      sessionAdded = new Set();
      initialNames = null;
    },
  };
}
