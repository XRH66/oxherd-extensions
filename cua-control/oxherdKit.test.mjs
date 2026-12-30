// extensions/cua-control/oxherdKit.test.mjs
// oxherd_kit and oxherd_look kit against a fake gateway. Run: node --test extensions/cua-control/oxherdKit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { registerOxherdTools } from "./oxherd.ts";
import { commandLine, isPlaceholder, kitText, maskUrl, missingSecrets } from "./oxherdKitText.ts";
import { KIT_DECLINED, KIT_NO_UI } from "./oxherdKit.ts";

const textOf = (result) => result.content.map((part) => part.text ?? "").join("\n");
const reply = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
const ok = (res, data) => reply(res, 200, data);

function tempEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oxherd-kit-"));
  const oldState = process.env.XHARNESS_STATE_DIR;
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.XHARNESS_STATE_DIR = path.join(root, "state");
  process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
  fs.mkdirSync(path.join(root, "state", "ui-control"), { recursive: true });
  fs.mkdirSync(path.join(root, "agent"), { recursive: true });
  fs.mkdirSync(path.join(root, "ws"), { recursive: true });
  t.after(() => {
    if (oldState === undefined) delete process.env.XHARNESS_STATE_DIR; else process.env.XHARNESS_STATE_DIR = oldState;
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, state: path.join(root, "state"), agent: path.join(root, "agent"), ws: path.join(root, "ws") };
}

async function gateway(t, handler) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      const entry = { method: req.method, url: req.url, pathname: url.pathname, query: url.searchParams, body: text === "" ? null : JSON.parse(text) };
      requests.push(entry);
      try { handler(entry, res, requests); } catch (err) { reply(res, 500, { error: String(err) }); }
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { url: "http://127.0.0.1:" + srv.address().port, requests };
}

function writeGateway(state, url) {
  fs.writeFileSync(path.join(state, "ui-control", "gateway.json"), JSON.stringify({ url, key: "k".repeat(64) }));
}

function fakePi() {
  const handlers = new Map(), listeners = new Map(), tools = new Map(), regs = [], unregs = [];
  let onRegister = null;
  const add = (map, name, fn) => {
    const set = map.get(name) || new Set(); set.add(fn); map.set(name, set);
    return () => { set.delete(fn); if (set.size === 0) map.delete(name); };
  };
  const api = {
    on(name, fn) { return add(handlers, name, fn); },
    events: {
      on(channel, fn) { return add(listeners, channel, fn); },
      emit(channel, data) { for (const fn of [...(listeners.get(channel) || [])]) fn(data); },
    },
    registerTool(def) { tools.set(def.name, { ...def, exposure: def.exposure ?? "direct" }); },
    getAllTools() { return [...tools.values()]; },
    registerMcpServer(name, config) { regs.push({ name, config }); onRegister?.(name); },
    unregisterMcpServer(name) {
      unregs.push(name);
      for (const key of [...tools.keys()]) if (key.startsWith("mcp_" + name + "_")) tools.delete(key);
    },
    registerCommand() {},
    appendEntry() {},
  };
  return {
    api, tools, regs, unregs,
    onRegister(fn) { onRegister = fn; },
    addTool(name) { tools.set(name, { name, exposure: "direct" }); },
    async fire(name, event = {}, ctx) {
      for (const fn of [...(handlers.get(name) || [])]) await fn(event, ctx);
    },
  };
}

function makeCtx(ws, answer = true) {
  const ui = {
    prompts: [],
    answer,
    async confirm(title, body, options) {
      ui.prompts.push({ title, body, options });
      return typeof ui.answer === "function" ? ui.answer(title, body) : ui.answer;
    },
  };
  const ctx = { cwd: ws, hasUI: true, ui, sessionManager: { getSessionId: () => "s1", getEntries: () => [] } };
  return { ctx, ui };
}

async function setup(t, handler, options = {}) {
  const env = options.env ?? tempEnv(t);
  const srv = await gateway(t, handler);
  writeGateway(env.state, srv.url);
  const pi = fakePi();
  if (options.up) options.up(pi);
  registerOxherdTools(pi.api, { kitConnectMs: options.connectMs ?? 80 });
  const { ctx, ui } = makeCtx(env.ws, options.answer ?? true);
  await pi.fire("session_start", {}, ctx);
  const kit = pi.tools.get("oxherd_kit");
  const look = pi.tools.get("oxherd_look");
  const run = async (params, runCtx = ctx) => textOf(await kit.execute("c1", params, undefined, undefined, runCtx));
  return { ...env, ...srv, pi, ctx, ui, run, kit, look };
}

test("占位密钥和敏感值显示为四个点；kit 每行一项且最多 60 行", () => {
  for (const value of ["", "  ", "<your-key>", "Bearer <token>", "${API_KEY}", "YOUR_KEY", "xxx", "Xxx", "your-api-key"]) {
    assert.equal(isPlaceholder(value), true, JSON.stringify(value));
  }
  assert.equal(isPlaceholder("sk-real-123"), false);
  assert.deepEqual(missingSecrets({ env: { API_KEY: "", LIBTV_TOKEN: "xxx", MODE: "" } }), ["API_KEY", "LIBTV_TOKEN"]);
  assert.deepEqual(missingSecrets({ env: { API_KEY: "sk-real" } }), []);
  assert.deepEqual(missingSecrets({ headers: { Authorization: "Bearer <token>" } }), ["Authorization"]);
  assert.deepEqual(missingSecrets({ args: ["--token", "your-token"] }), ["命令里的密钥"]);
  assert.deepEqual(missingSecrets({ args: ["--port", "1234"] }), []);
  assert.deepEqual(missingSecrets({ url: "https://u:xxx@x.example/mcp?api_key=YOUR_KEY" }), ["网址里的密钥"]);
  assert.deepEqual(missingSecrets({ url: "https://u:pw@x.example/mcp?token=real" }), []);
  assert.equal(maskUrl("https://u:pass@x.example/mcp?token=tok&mode=x"), "https://u:••••@x.example/mcp?token=••••&mode=x");
  assert.equal(maskUrl("https://x.example/mcp?token=••••••••"), "https://x.example/mcp?token=••••");
  assert.equal(commandLine("node", ["s.js", "--token=abc", "--api-key", "def", "--port", "1"]), "node s.js --token=•••• --api-key •••• --port 1");
  const long = "长".repeat(70);
  const text = kitText({
    skills: [
      { id: "a", name: "a", description: long, scope: "global", enabled: true },
      { id: "b", name: "b", description: "短说明", scope: "project", enabled: false },
    ],
    servers: [{ name: "up", disabled: false }, { name: "down", disabled: true }],
  }, (name) => name === "up");
  assert.equal(text, ["MCP up（开，已连上）", "MCP down（关，没连上）", "技能 a（开，所有项目）：" + "长".repeat(30) + "…", "技能 b（关，当前项目）：短说明"].join("\n"));
  const many = { skills: Array.from({ length: 70 }, (_, i) => ({ id: "s" + i, name: "s" + i, description: "d", scope: "global", enabled: true })), servers: [] };
  const listed = kitText(many, () => false).split("\n");
  assert.equal(listed.length, 61);
  assert.equal(listed.at(-1), "还有 10 个没有列出。");
});

test("每个动作都先请用户确认，拒绝或没有确认界面时什么都不改", async (t) => {
  const skills = [
    { id: "alpha", name: "alpha", description: "说明", scope: "global", enabled: true, isLinked: false, dirPath: "C:\\skills\\alpha", filePath: "C:\\skills\\alpha\\SKILL.md" },
    { id: "linked", name: "linked", description: "", scope: "project", enabled: true, isLinked: true, linkedTarget: "D:\\shared\\linked", dirPath: "C:\\ws\\.pi\\skills\\linked" },
    { id: "beta", name: "beta", description: "", scope: "project", enabled: false, isLinked: false, dirPath: "C:\\ws\\.pi\\skills\\beta" },
  ];
  const snapshot = { skills, externalCandidates: [], paths: {} };
  const servers = [
    { name: "cmd", transport: "stdio", command: "node", args: ["server.js", "--token=••••••••", "--verbose"], env: { API_KEY: "••••••••", MODE: "dev" }, headers: {}, disabled: false, lifecycle: "eager" },
    { name: "web", transport: "http", url: "https://user:••••••••@mcp.example/x?token=••••••••", command: "", args: [], env: {}, headers: { Authorization: "••••••••", "X-Trace": "somevalue" }, disabled: false, lifecycle: "eager" },
  ];
  const g = await setup(t, (entry, res) => {
    if (entry.pathname === "/api/x-harness/skills/copy") {
      if (entry.body.check) return ok(res, { id: entry.body.id ?? "from-base", name: "My Skill", description: "x", files: 3, bytes: 2048, runnable: Array.from({ length: 10 }, (_, i) => "run" + i + ".py") });
      return ok(res, { ...snapshot, installed: { id: entry.body.id, scope: entry.body.scope, file: "C:\\skills\\My Skill\\SKILL.md", files: 3, bytes: 2048 } });
    }
    if (entry.pathname === "/api/x-harness/skills") return ok(res, snapshot);
    if (entry.pathname.startsWith("/api/x-harness/skills/")) return ok(res, snapshot);
    if (entry.pathname === "/api/x-harness/mcp-config") return ok(res, { servers, mcpPath: "C:\\agent\\mcp.json" });
    if (entry.pathname.startsWith("/api/x-harness/mcp-config/")) return ok(res, { servers, mcpPath: "C:\\agent\\mcp.json" });
    if (entry.pathname === "/api/x-harness/ui-control/run") return ok(res, { ok: true, data: {} });
    reply(res, 404, { error: "not found " + entry.pathname });
  }, { answer: false });
  let result = await g.run({ action: "add_skill", name: "my-skill", from: "C:\\src\\skill", scope: "project" });
  assert.equal(result, KIT_DECLINED);
  let p = g.ui.prompts.at(-1);
  assert.deepEqual(p.options, { blockedKind: "permission" });
  assert.equal(p.title, "安装技能：My Skill");
  assert.ok(p.body.includes("名字：My Skill（ID：my-skill）"), p.body);
  assert.ok(p.body.includes("范围：当前项目"), p.body);
  assert.ok(p.body.includes("来源文件夹：C:\\src\\skill"), p.body);
  assert.ok(p.body.includes("文件：3 个，共 2 KB"), p.body);
  for (let i = 0; i < 8; i += 1) assert.ok(p.body.includes("run" + i + ".py"), p.body);
  assert.ok(p.body.includes("等 10 个"), p.body);
  assert.ok(!p.body.includes("run8.py") && !p.body.includes("run9.py"), p.body);

  result = await g.run({ action: "add_mcp", name: "cmd2", config: { command: "node", args: ["server.js", "--token=topsecret", "--api-key", "supersecret", "--port", "1234"], env: { API_KEY: "envsecret", MODE: "dev" }, cwd: "C:\\work" } });
  assert.equal(result, KIT_DECLINED);
  p = g.ui.prompts.at(-1);
  assert.equal(p.title, "安装 MCP：cmd2");
  assert.ok(p.body.includes("命令：node server.js --token=•••• --api-key •••• --port 1234"), p.body);
  assert.ok(p.body.includes("环境变量：API_KEY、MODE"), p.body);
  for (const secret of ["topsecret", "supersecret", "envsecret"]) assert.ok(!p.body.includes(secret), secret);

  result = await g.run({ action: "add_mcp", name: "http2", config: { url: "https://user:passw0rd@mcp.example/x?token=urltoken&mode=x", headers: { Authorization: "Bearer headersecret", "X-Trace": "trace" }, type: "sse" } });
  assert.equal(result, KIT_DECLINED);
  p = g.ui.prompts.at(-1);
  assert.equal(p.title, "安装 MCP：http2");
  assert.ok(p.body.includes("地址：https://user:••••@mcp.example/x?token=••••&mode=x"), p.body);
  assert.ok(p.body.includes("请求头：Authorization、X-Trace"), p.body);
  for (const secret of ["passw0rd", "urltoken", "headersecret", "trace"]) assert.ok(!p.body.includes(secret), secret);

  for (const [params, title, needle] of [
    [{ action: "on", name: "alpha" }, "开启技能：alpha", "范围：所有项目"],
    [{ action: "off", name: "alpha" }, "关闭技能：alpha", "操作：关闭技能"],
    [{ action: "remove", name: "linked" }, "移除技能：linked", "只去掉链接，原文件夹不动"],
    [{ action: "on", name: "cmd" }, "开启 MCP：cmd", "命令：node server.js --token=•••• --verbose"],
    [{ action: "off", name: "cmd" }, "关闭 MCP：cmd", "环境变量：API_KEY、MODE"],
    [{ action: "remove", name: "web" }, "移除 MCP：web", "地址：https://user:••••@mcp.example/x?token=••••"],
  ]) {
    assert.equal(await g.run(params), KIT_DECLINED);
    p = g.ui.prompts.at(-1);
    assert.equal(p.title, title);
    assert.ok(p.body.includes(needle), p.body);
    assert.ok(!p.body.includes("••••••••"), p.body);
    assert.deepEqual(p.options, { blockedKind: "permission" });
  }
  assert.equal(g.ui.prompts.length, 9);
  const copyRequests = g.requests.filter((r) => r.pathname === "/api/x-harness/skills/copy");
  assert.equal(copyRequests.length, 1);
  assert.equal(copyRequests[0].body.check, true);
  for (const r of g.requests) {
    if (r.pathname.startsWith("/api/x-harness/skills") || r.pathname.startsWith("/api/x-harness/mcp-config") || r.pathname.startsWith("/api/x-harness/ui-control")) {
      if (r.method === "GET" || r.pathname === "/api/x-harness/skills/copy") continue;
      assert.fail("拒绝后仍发出写请求 " + r.method + " " + r.pathname);
    }
  }
  assert.equal(g.pi.regs.length, 0);
  assert.equal(g.pi.unregs.length, 0);
  const before = g.requests.length;
  const noUi = { ...g.ctx, hasUI: false, ui: undefined };
  assert.equal(await g.run({ action: "add_mcp", name: "x", config: { command: "node" } }, noUi), KIT_NO_UI);
  assert.equal(g.requests.length, before);
  assert.equal(g.ui.prompts.length, 9);
});

test("密钥不进对话框、回答和日志；占位密钥存成关闭并打开 MCP 页", async (t) => {
  const logs = [];
  const oldConsole = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const key of Object.keys(oldConsole)) console[key] = (...args) => { logs.push(args.map(String).join(" ")); };
  t.after(() => Object.assign(console, oldConsole));
  const g = await setup(t, (entry, res) => {
    if (entry.pathname === "/api/x-harness/mcp-config") return ok(res, { servers: [{ name: "Taken", transport: "stdio", command: "node" }], mcpPath: "C:\\agent\\mcp.json" });
    if (entry.pathname === "/api/x-harness/mcp-config/import-json") return ok(res, { servers: [], mcpPath: "C:\\agent\\mcp.json" });
    if (entry.pathname === "/api/x-harness/ui-control/run") return ok(res, { ok: true, data: { tab: { id: "mcp", kind: "panel", title: "MCP", shown: true }, onScreen: true } });
    reply(res, 404, { error: "not found " + entry.pathname });
  });
  g.pi.onRegister((name) => { if (name === "demo") g.pi.addTool("mcp_demo_echo"); });
  assert.match(await g.run({ action: "add_mcp", name: "taken", config: { command: "node" } }), /^已经有叫“taken”的 MCP，没有改动。/);
  assert.equal(g.ui.prompts.length, 0);
  const secrets = ["passw0rd", "urltoken", "headersecret", "tracevalue"];
  const result = await g.run({ action: "add_mcp", name: "demo", config: { url: "https://user:passw0rd@mcp.example/x?token=urltoken", headers: { Authorization: "Bearer headersecret", "X-Trace": "tracevalue" }, type: "sse" } });
  assert.ok(result.includes("mcp_demo_echo"), result);
  const prompt = g.ui.prompts.at(-1);
  const importReq = g.requests.find((r) => r.pathname === "/api/x-harness/mcp-config/import-json");
  assert.equal(importReq.body.json.mcpServers.demo.lifecycle, "eager");
  assert.equal(importReq.body.json.mcpServers.demo.type, "sse");
  assert.equal(importReq.body.json.mcpServers.demo.enabled, undefined);
  for (const secret of secrets) {
    assert.ok(!prompt.body.includes(secret), "dialog " + secret);
    assert.ok(!result.includes(secret), "answer " + secret);
    assert.ok(!logs.join("\n").includes(secret), "log " + secret);
  }
  const placeholderCases = [
    { name: "p0", lacks: "API_KEY", config: { command: "node", args: ["s.js"], env: { API_KEY: "" } } },
    { name: "p1", lacks: "LIBTV_TOKEN", config: { command: "node", args: ["s.js"], env: { LIBTV_TOKEN: "<your-key>" } } },
    { name: "p2", lacks: "命令里的密钥", config: { command: "node", args: ["s.js", "--token=${TOKEN}"] } },
    { name: "p3", lacks: "Authorization", config: { url: "https://mcp.example/mcp", headers: { Authorization: "Bearer YOUR_KEY" } } },
    { name: "p4", lacks: "命令里的密钥", config: { command: "node", args: ["s.js", "--token", "xxx"] } },
    { name: "p5", lacks: "网址里的密钥", config: { url: "https://mcp.example/mcp?api_key=your-key" } },
  ];
  const beforeImports = g.requests.filter((r) => r.pathname === "/api/x-harness/mcp-config/import-json").length;
  for (const item of placeholderCases) {
    const answer = await g.run({ action: "add_mcp", name: item.name, config: item.config });
    assert.equal(answer, `已存好，还没启用：缺 ${item.lacks}。请用户在 MCP 页填好并打开；填好之前用不了。`);
    assert.ok(g.ui.prompts.at(-1).body.includes("还缺：" + item.lacks));
  }
  const imports = g.requests.filter((r) => r.pathname === "/api/x-harness/mcp-config/import-json").slice(beforeImports);
  assert.equal(imports.length, placeholderCases.length);
  for (let i = 0; i < placeholderCases.length; i += 1) {
    const saved = imports[i].body.json.mcpServers[placeholderCases[i].name];
    assert.equal(saved.enabled, false, placeholderCases[i].name);
    assert.equal(saved.lifecycle, "eager");
  }
  const shows = g.requests.filter((r) => r.pathname === "/api/x-harness/ui-control/run");
  assert.equal(shows.length, placeholderCases.length);
  for (const show of shows) {
    assert.equal(show.body.action, "show");
    assert.deepEqual(show.body.args, { panel: "mcp" });
    assert.equal(show.body.session, "s1");
  }
  assert.equal(g.pi.regs.length, 1);
  assert.equal(g.pi.regs[0].name, "demo");
});

test("未知键拒收、重名要写 skill:/mcp:，on 用 _now 注册，off/remove 只退掉本会话注册的", async (t) => {
  const skills = [
    { id: "alpha", name: "alpha", description: "", scope: "global", enabled: true, isLinked: false, dirPath: "C:\\skills\\alpha" },
    { id: "shared", name: "shared", description: "技能说明", scope: "project", enabled: false, isLinked: false, dirPath: "C:\\ws\\.pi\\skills\\shared" },
    { id: "linked", name: "linked", description: "", scope: "global", enabled: true, isLinked: true, linkedTarget: "D:\\src\\linked", dirPath: "C:\\agent\\skills\\linked" },
  ];
  const servers = [
    { name: "shared", transport: "stdio", command: "node", args: ["shared.js"], env: {}, headers: {}, disabled: false, lifecycle: "eager" },
    { name: "legacy", transport: "stdio", command: "node", args: ["legacy.js"], env: {}, headers: {}, disabled: true, lifecycle: "lazy" },
    { name: "loaded", transport: "stdio", command: "node", args: ["loaded.js"], env: {}, headers: {}, disabled: false, lifecycle: "eager" },
    { name: "web", transport: "http", url: "https://mcp.example/x", command: "", args: [], env: {}, headers: { Authorization: "secret" }, disabled: false, lifecycle: "eager" },
  ];
  const env = tempEnv(t);
  const mcpFile = path.join(env.agent, "mcp.json");
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: {
    legacy: { command: "node", args: ["legacy.js"], enabled: false },
    loaded: { command: "node", args: ["loaded.js"], lifecycle: "eager" },
  } }));
  const g = await setup(t, (entry, res) => {
    if (entry.pathname === "/api/x-harness/skills") return ok(res, { skills, externalCandidates: [], paths: {} });
    if (entry.pathname.startsWith("/api/x-harness/skills/")) return ok(res, { skills, externalCandidates: [], paths: {} });
    if (entry.pathname === "/api/x-harness/mcp-config") return ok(res, { servers, mcpPath: mcpFile });
    if (entry.pathname.startsWith("/api/x-harness/mcp-config/")) {
      const name = decodeURIComponent(entry.pathname.slice("/api/x-harness/mcp-config/".length));
      const server = servers.find((s) => s.name === name);
      if (entry.method === "PUT" && server) {
        if (entry.body.disabled !== undefined) server.disabled = entry.body.disabled;
        if (entry.body.lifecycle) server.lifecycle = entry.body.lifecycle;
        const raw = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
        const cur = raw.mcpServers[name] ?? { command: server.command, args: server.args };
        if (server.transport === "http") { cur.url = server.url; cur.headers = server.headers; } else { cur.command = server.command; cur.args = server.args; cur.env = server.env; }
        if (entry.body.disabled) cur.enabled = false; else delete cur.enabled;
        if (entry.body.lifecycle) cur.lifecycle = entry.body.lifecycle;
        raw.mcpServers[name] = cur;
        fs.writeFileSync(mcpFile, JSON.stringify(raw));
      }
      if (entry.method === "DELETE" && server) servers.splice(servers.indexOf(server), 1);
      return ok(res, { servers, mcpPath: mcpFile });
    }
    reply(res, 404, { error: "not found " + entry.pathname });
  }, { env });
  g.pi.onRegister((name) => g.pi.addTool("mcp_" + name + "_ping"));
  g.pi.addTool("mcp_loaded_ping");

  let answer = await g.run({ action: "add_mcp", name: "bad", config: { command: "node", args: ["x"], disabled: true, lifecycle: "eager", extra: 1 } });
  assert.ok(answer.includes("不支持") && answer.includes("disabled") && answer.includes("lifecycle") && answer.includes("extra"), answer);
  answer = await g.run({ action: "add_mcp", name: "badhttp", config: { url: "https://x.example/mcp", auth: { type: "oauth" } } });
  assert.ok(answer.includes("不支持") && answer.includes("auth"), answer);
  assert.equal(g.ui.prompts.length, 0);
  assert.equal(g.requests.length, 0);

  answer = await g.run({ action: "on", name: "shared" });
  assert.ok(answer.includes("skill:shared") && answer.includes("mcp:shared"), answer);
  assert.equal(g.ui.prompts.length, 0);

  answer = await g.run({ action: "on", name: "mcp:shared" });
  assert.equal(g.ui.prompts.at(-1).title, "开启 MCP：shared");
  assert.ok(g.ui.prompts.at(-1).body.includes("命令：node shared.js"));
  const putShared = g.requests.find((r) => r.method === "PUT" && r.pathname.endsWith("/shared"));
  assert.equal(putShared.body.disabled, false);
  assert.equal(putShared.body.lifecycle, "eager");
  assert.equal(putShared.body.command, "node");
  assert.equal(g.pi.regs.at(-1).name, "shared");
  assert.ok(answer.includes("mcp_shared_ping"), answer);

  answer = await g.run({ action: "on", name: "legacy" });
  const legacyReg = g.pi.regs.at(-1);
  assert.equal(legacyReg.name, "legacy_now");
  assert.equal(legacyReg.config.lifecycle, "eager");
  assert.equal(legacyReg.config.command, "node");
  assert.ok(answer.includes("mcp_legacy_now_ping"), answer);
  const legacyPut = g.requests.filter((r) => r.method === "PUT" && r.pathname.endsWith("/legacy")).at(-1);
  assert.equal(legacyPut.body.disabled, false);
  assert.equal(legacyPut.body.command, "node");

  answer = await g.run({ action: "off", name: "legacy" });
  assert.ok(g.pi.unregs.includes("legacy_now"), JSON.stringify(g.pi.unregs));
  assert.ok(!answer.includes("重新打开会话"), answer);

  answer = await g.run({ action: "off", name: "loaded" });
  assert.ok(answer.includes("重新打开会话"), answer);
  assert.ok(!g.pi.unregs.includes("loaded"));
  answer = await g.run({ action: "remove", name: "loaded" });
  assert.ok(answer.includes("重新打开会话"), answer);
  assert.ok(!g.pi.unregs.includes("loaded"));
  assert.ok(g.requests.some((r) => r.method === "DELETE" && r.pathname.endsWith("/loaded")));

  answer = await g.run({ action: "on", name: "alpha" });
  assert.equal(answer, "已开启技能“alpha”。");
  const skillPut = g.requests.filter((r) => r.method === "PUT" && r.pathname.includes("/skills/")).at(-1);
  assert.equal(skillPut.pathname, "/api/x-harness/skills/global/alpha");
  assert.equal(skillPut.query.get("workspacePath"), env.ws);
  assert.deepEqual(skillPut.body, { enabled: true });

  answer = await g.run({ action: "off", name: "skill:shared" });
  assert.equal(answer, "已关闭技能“shared”。");
  const sharedSkillPut = g.requests.filter((r) => r.method === "PUT" && r.pathname.includes("/skills/")).at(-1);
  assert.equal(sharedSkillPut.pathname, "/api/x-harness/skills/project/shared");
  assert.deepEqual(sharedSkillPut.body, { enabled: false });

  answer = await g.run({ action: "remove", name: "linked" });
  assert.ok(answer.includes("只去掉了链接，原文件夹没动"), answer);
  assert.ok(g.requests.some((r) => r.method === "DELETE" && r.pathname === "/api/x-harness/skills/global/linked"));
});

test("add_skill 回答新 SKILL.md 路径；look kit 列状态；工具名最多列 15 个，超时说清", async (t) => {
  const g = await setup(t, (entry, res) => {
    if (entry.pathname === "/api/x-harness/skills/copy") {
      if (entry.body.check) return ok(res, { id: entry.body.id ?? "demo", name: "demo", description: "说明", files: 1, bytes: 20, runnable: [] });
      return ok(res, { skills: [], externalCandidates: [], paths: {}, installed: { id: "demo", scope: "global", file: "C:\\agent\\skills\\demo\\SKILL.md", files: 1, bytes: 20 } });
    }
    if (entry.pathname === "/api/x-harness/skills") return ok(res, { skills: [
      { id: "long", name: "long", description: "说明".repeat(40), scope: "project", enabled: true },
      { id: "short", name: "short", description: "短说明", scope: "global", enabled: false },
    ], externalCandidates: [], paths: {} });
    if (entry.pathname === "/api/x-harness/mcp-config") return ok(res, { servers: [
      { name: "up", transport: "stdio", command: "node", args: ["up.js"], disabled: false },
      { name: "down", transport: "http", url: "https://mcp.example/x", disabled: true },
    ], mcpPath: "C:\\agent\\mcp.json" });
    if (entry.pathname === "/api/x-harness/mcp-config/import-json") return ok(res, { servers: [], mcpPath: "C:\\agent\\mcp.json" });
    reply(res, 404, { error: "not found " + entry.pathname });
  }, { connectMs: 40 });
  g.pi.addTool("mcp_up_ping");
  const answer = await g.run({ action: "add_skill", from: "C:\\src\\demo" });
  assert.equal(answer, "已装好技能“demo”：C:\\agent\\skills\\demo\\SKILL.md\n现在读这个文件就能用；新会话会自动带上。");
  const copies = g.requests.filter((r) => r.pathname === "/api/x-harness/skills/copy");
  assert.equal(copies.length, 2);
  assert.deepEqual(copies[1].body, { sourceDir: "C:\\src\\demo", id: "demo", scope: "global" });

  const looked = textOf(await g.look.execute("c2", { what: "kit" }, undefined, undefined, g.ctx));
  const lines = looked.split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[0], "MCP up（开，已连上）");
  assert.equal(lines[1], "MCP down（关，没连上）");
  assert.equal(lines[2], "技能 long（开，当前项目）：" + "说明".repeat(15) + "…");
  assert.equal(lines[3], "技能 short（关，所有项目）：短说明");
  const getSkills = g.requests.find((r) => r.pathname === "/api/x-harness/skills");
  assert.equal(getSkills.query.get("workspacePath"), g.ws);

  g.pi.onRegister((name) => { if (name === "many") for (let i = 0; i < 17; i += 1) g.pi.addTool("mcp_" + name + "_t" + i); });
  const many = await g.run({ action: "add_mcp", name: "many", config: { command: "node", args: ["many.js"] } });
  for (let i = 0; i < 15; i += 1) assert.ok(many.includes("mcp_many_t" + i), many);
  assert.ok(!many.includes("mcp_many_t15") && !many.includes("mcp_many_t16"), many);
  assert.ok(many.includes("等 17 个"), many);

  g.pi.onRegister(null);
  const timeout = await g.run({ action: "add_mcp", name: "slow", config: { command: "node", args: ["slow.js"] } });
  assert.match(timeout, /^已装好，但这个会话没有连上：.+。新会话会再试一次。$/);
});

test("网址型 MCP 要登录时说清怎么登录，不等满连接时限", async (t) => {
  const locked = http.createServer((_req, res) => { res.writeHead(401); res.end(); });
  await new Promise((resolve) => locked.listen(0, "127.0.0.1", resolve));
  t.after(() => locked.close());
  const url = `http://127.0.0.1:${locked.address().port}/mcp`;
  const env = tempEnv(t);
  const mcpPath = path.join(env.agent, "mcp.json");
  fs.writeFileSync(mcpPath, JSON.stringify({ mcpServers: { canvas: { url, auth: { type: "oauth", clientName: "Pi" } } } }));
  const servers = [{ name: "canvas", transport: "http", url, command: "", args: [], env: {}, headers: {}, disabled: true, lifecycle: "eager" }];
  const g = await setup(t, (entry, res) => ok(res, { servers, mcpPath, skills: [], externalCandidates: [], paths: {} }), { connectMs: 20_000, env });
  const started = Date.now();
  const result = await g.run({ action: "add_mcp", name: "locked", config: { url } });
  assert.equal(result, "需要登录，用 mcp_connect 连接它，登录页会开在右栏。");
  assert.ok(Date.now() - started < 5_000);
  const saved = g.requests.find((r) => r.pathname === "/api/x-harness/mcp-config/import-json").body.json.mcpServers.locked;
  assert.deepEqual(saved.oauth, {}, "不写这一项，mcp_connect 不会去开登录页");
  assert.deepEqual(g.pi.regs.at(-1).config.oauth, {});

  // 用户原来写的 auth 要换成 Pi 认的 oauth 再登记，否则 Pi 直接拒绝
  assert.equal(await g.run({ action: "on", name: "canvas" }), "已开启 MCP “canvas”，但需要登录，用 mcp_connect 连接它，登录页会开在右栏。");
  assert.deepEqual(g.pi.regs.at(-1).config, { url, oauth: { type: "oauth", clientName: "Pi" }, lifecycle: "eager" });
});

test("网关的中文错误原样作为回答", async (t) => {
  const g = await setup(t, (entry, res) => {
    if (entry.pathname === "/api/x-harness/skills/copy") return reply(res, 400, { error: "来源技能文件夹不存在：C:\\nope" });
    if (entry.pathname === "/api/x-harness/mcp-config/import-json") return reply(res, 409, { error: "已存在同名服务器：demo，本次未导入" });
    if (entry.pathname === "/api/x-harness/skills") return reply(res, 422, { error: "文件读不懂" });
    if (entry.pathname === "/api/x-harness/mcp-config") return ok(res, { servers: [], mcpPath: "" });
    reply(res, 404, { error: "not found" });
  });
  assert.equal(await g.run({ action: "add_skill", from: "C:\\nope" }), "来源技能文件夹不存在：C:\\nope");
  assert.equal(g.ui.prompts.length, 0);
  assert.equal(await g.run({ action: "add_mcp", name: "demo", config: { command: "node" } }), "已存在同名服务器：demo，本次未导入");
  assert.equal(textOf(await g.look.execute("c1", { what: "kit" }, undefined, undefined, g.ctx)), "文件读不懂");
});
