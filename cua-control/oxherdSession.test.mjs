// extensions/cua-control/oxherdSession.test.mjs
// oxherd_session and oxherd_look usage/models. Run: node --test extensions/cua-control/oxherdSession.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { registerOxherdTools } from "./oxherd.ts";
import {
  createSession, SESSION_DECLINED, SESSION_NO_UI, SESSION_SUBAGENT,
  COMPACT_QUEUED, COMPACT_WARNING, COMPACT_CONTINUE, COMPACT_CONTINUE_TYPE,
  MODEL_CACHE_WARNING, MODEL_NO_ACCOUNT,
} from "./oxherdSession.ts";

const textOf = (result) => result.content.map((part) => part.text ?? "").join("\n");
const reply = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };

function makePi() {
  const handlers = new Map(), tools = new Map();
  const state = { setModelCalls: [], setThinkingCalls: [], setSessionNameCalls: [], sent: [], level: "off", sessionName: undefined, modelAnswer: true, clamp: (level) => level };
  const add = (map, name, fn) => {
    const set = map.get(name) || new Set(); set.add(fn); map.set(name, set);
    return () => { set.delete(fn); if (set.size === 0) map.delete(name); };
  };
  const api = {
    on(name, fn) { return add(handlers, name, fn); },
    events: { on() { return () => {}; }, emit() {} },
    registerTool(def) { tools.set(def.name, { ...def, exposure: def.exposure ?? "direct" }); },
    getAllTools() { return [...tools.values()]; },
    registerCommand() {},
    appendEntry() {},
    async setModel(model) {
      state.setModelCalls.push(model);
      if (state.modelAnswer === false) return false;
      return true;
    },
    getThinkingLevel() { return state.level; },
    setThinkingLevel(level) { state.setThinkingCalls.push(level); state.level = state.clamp(level); },
    setSessionName(name) { state.setSessionNameCalls.push(name); state.sessionName = name; },
    sendMessage(message, options) { state.sent.push({ message, options }); },
  };
  return { api, tools, state, handlers, async fire(name, event = {}, ctx) { for (const fn of [...(handlers.get(name) || [])]) await fn(event, ctx); } };
}

function model(provider, id, name = id, contextWindow = 200000) { return { provider, id, name, contextWindow }; }

function makeCtx(options = {}) {
  const models = options.models ?? [
    model("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
    model("anthropic", "claude-opus-4", "Claude Opus 4"),
    model("openai", "gpt-5", "GPT-5", 400000),
    model("google", "gemini-2.5-pro", "Gemini 2.5 Pro", 1000000),
  ];
  let availableCalls = 0;
  const ctx = {
    hasUI: options.hasUI ?? true,
    cwd: "C:\\ws",
    model: options.current ?? models[0],
    thinkingLevel: options.level ?? "off",
    scopedModels: options.scopedModels ?? [],
    _idle: true, _pending: false, _compactCalls: [], _answer: options.answer ?? true,
    get availableCalls() { return availableCalls; },
    modelRegistry: { getAvailable() { availableCalls += 1; return options.available ?? models; } },
    getContextUsage() { return options.usage === undefined ? { tokens: 123000, contextWindow: 400000, percent: 30.75 } : options.usage; },
    isIdle() { return ctx._idle; },
    hasPendingMessages() { return ctx._pending; },
    compact(opts) { ctx._compactCalls.push(opts); },
    sessionManager: { getSessionId: () => "s1", getEntries: () => [] },
  };
  ctx.ui = {
    prompts: [], notices: [],
    async confirm(title, body, opts) { ctx.ui.prompts.push({ title, body, options: opts }); return typeof ctx._answer === "function" ? ctx._answer(title, body) : ctx._answer; },
    notify(message, type) { ctx.ui.notices.push({ message, type }); },
  };
  return ctx;
}

async function setup(options = {}) {
  const pi = makePi();
  const session = createSession(pi.api);
  const ctx = makeCtx(options);
  pi.state.level = ctx.thinkingLevel;
  const run = (params, runCtx = ctx) => session.execute(params, runCtx);
  return { pi, session, ctx, run };
}

test("model 匹配 provider/id、唯一 id、名字片段，同模型不问，候选最多 12 个", async () => {
  let h = await setup();
  let answer = await h.run({ action: "model", value: "openai/gpt-5" });
  assert.equal(answer, `已换成 openai/gpt-5。`);
  assert.equal(h.pi.state.setModelCalls.at(-1).provider, "openai");
  assert.equal(h.pi.state.setModelCalls.at(-1).id, "gpt-5");
  answer = await h.run({ action: "model", value: "OPUS" });
  assert.equal(answer, "已换成 anthropic/claude-opus-4。");
  answer = await h.run({ action: "model", value: "gemini 2.5" });
  assert.equal(answer, "已换成 google/gemini-2.5-pro。");
  h = await setup();
  answer = await h.run({ action: "model", value: "gpt" });
  assert.equal(answer, "已换成 openai/gpt-5。");
  answer = await h.run({ action: "model", value: "claude" });
  assert.ok(answer.includes("有多个模型符合“claude”"), answer);
  assert.ok(answer.includes("anthropic/claude-sonnet-4-5") && answer.includes("anthropic/claude-opus-4"), answer);
  assert.equal(h.ctx.ui.prompts.length, 1);
  h = await setup();
  answer = await h.run({ action: "model", value: "anthropic/claude-sonnet-4-5" });
  assert.equal(answer, "现在用的就是 anthropic/claude-sonnet-4-5，没有改动。");
  assert.equal(h.ctx.ui.prompts.length, 0);
  h = await setup();
  answer = await h.run({ action: "model", value: "nope" });
  assert.ok(answer.includes("没有找到“nope”") && answer.includes("google/gemini-2.5-pro"), answer);
  const many = Array.from({ length: 15 }, (_, i) => model("p", "m" + i, "Model " + i));
  h = await setup({ models: many });
  answer = await h.run({ action: "model", value: "zzz" });
  assert.equal(answer.split("\n").slice(1).length, 12);
  h = await setup({ scopedModels: [{ model: model("openai", "gpt-5", "GPT-5") }] });
  answer = await h.run({ action: "model", value: "opus" });
  assert.ok(answer.includes("没有找到") && answer.includes("openai/gpt-5") && !answer.includes("claude-opus-4"), answer);
  assert.equal(h.ctx.availableCalls, 0);
  h = await setup();
  await h.run({ action: "model", value: "gpt-5" });
  assert.equal(h.ctx.availableCalls, 1);
  assert.equal(h.ctx.ui.prompts[0].title, "换模型：anthropic/claude-sonnet-4-5 → openai/gpt-5");
  assert.equal(h.ctx.ui.prompts[0].body, MODEL_CACHE_WARNING);
  assert.deepEqual(h.ctx.ui.prompts[0].options, { blockedKind: "permission" });
});

test("换模型未同意、无界面不改；setModel 返回 false 说没有账号", async () => {
  let h = await setup({ answer: false });
  let answer = await h.run({ action: "model", value: "openai/gpt-5" });
  assert.equal(answer, SESSION_DECLINED);
  assert.equal(h.pi.state.setModelCalls.length, 0);
  assert.equal(h.ctx.ui.prompts.length, 1);
  h = await setup();
  h.pi.state.modelAnswer = false;
  answer = await h.run({ action: "model", value: "openai/gpt-5" });
  assert.equal(answer, MODEL_NO_ACCOUNT);
  assert.equal(h.pi.state.setModelCalls.length, 1);
  h = await setup({ hasUI: false });
  answer = await h.run({ action: "model", value: "openai/gpt-5" });
  assert.equal(answer, SESSION_NO_UI);
  assert.equal(h.pi.state.setModelCalls.length, 0);
});

test("thinking 校验七个档位，按 Pi 钳制后的实际档位回答，未同意不改", async () => {
  let h = await setup({ level: "medium" });
  h.pi.state.clamp = (level) => (level === "max" ? "high" : level);
  let answer = await h.run({ action: "thinking", value: "max" });
  assert.equal(answer, "思考档位已设为 high。");
  assert.equal(h.pi.state.setThinkingCalls.at(-1), "max");
  assert.equal(h.pi.state.level, "high");
  assert.equal(h.ctx.ui.prompts.at(-1).title, "改思考档位：medium → max");
  assert.equal(h.ctx.ui.prompts.at(-1).body, "档位越高，想得越久，用的额度也越多。");
  assert.deepEqual(h.ctx.ui.prompts.at(-1).options, { blockedKind: "permission" });
  h = await setup({ level: "medium", answer: false });
  answer = await h.run({ action: "thinking", value: "high" });
  assert.equal(answer, SESSION_DECLINED);
  assert.equal(h.pi.state.setThinkingCalls.length, 0);
  assert.equal(h.pi.state.level, "medium");
  h = await setup({ level: "medium" });
  answer = await h.run({ action: "thinking", value: "turbo" });
  assert.ok(answer.includes("off") && answer.includes("max"), answer);
  assert.equal(h.ctx.ui.prompts.length, 0);
  h = await setup({ level: "off" });
  h.pi.state.clamp = () => "off";
  answer = await h.run({ action: "thinking", value: "high" });
  assert.equal(answer, "思考档位是 off，没有变化。");
  h = await setup({ level: "high" });
  assert.equal(await h.run({ action: "thinking", value: "high" }), "思考档位现在就是 high，没有改动。");
  assert.equal(h.ctx.ui.prompts.length, 0);
  h = await setup({ hasUI: false });
  assert.equal(await h.run({ action: "thinking", value: "high" }), SESSION_NO_UI);
  assert.equal(h.pi.state.setThinkingCalls.length, 0);
});

test("rename 直接改，去空白、一行、1 到 60 字", async () => {
  const h = await setup();
  let answer = await h.run({ action: "rename", value: "  新名字  " });
  assert.equal(answer, "会话名已改成“新名字”。");
  assert.deepEqual(h.pi.state.setSessionNameCalls, ["新名字"]);
  assert.equal(h.ctx.ui.prompts.length, 0);
  for (const value of ["", "   ", "a\nb", "a\r\nb"]) {
    assert.ok((await h.run({ action: "rename", value })).includes("会话名"), value);
  }
  assert.ok((await h.run({ action: "rename", value: "x".repeat(61) })).includes("60"));
  await h.run({ action: "rename", value: "x".repeat(60) });
  assert.equal(h.pi.state.setSessionNameCalls.at(-1).length, 60);
  await h.run({ action: "rename", value: "😀".repeat(60) });
  assert.equal(Array.from(h.pi.state.setSessionNameCalls.at(-1)).length, 60);
});

test("子智能体不能改会话设置，每个动作都拒绝", async (t) => {
  const oldChild = process.env.PI_SUBAGENT_CHILD;
  const oldParent = process.env.PI_SUBAGENT_PARENT_SESSION;
  process.env.PI_SUBAGENT_CHILD = "1";
  process.env.PI_SUBAGENT_PARENT_SESSION = " parent-1 ";
  t.after(() => {
    if (oldChild === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = oldChild;
    if (oldParent === undefined) delete process.env.PI_SUBAGENT_PARENT_SESSION; else process.env.PI_SUBAGENT_PARENT_SESSION = oldParent;
  });
  const h = await setup();
  for (const params of [
    { action: "model", value: "openai/gpt-5" },
    { action: "thinking", value: "high" },
    { action: "compact", value: "保留" },
    { action: "rename", value: "名字" },
  ]) assert.equal(await h.run(params), SESSION_SUBAGENT);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx.ui.prompts.length, 0);
  assert.equal(h.pi.state.setModelCalls.length + h.pi.state.setThinkingCalls.length + h.pi.state.setSessionNameCalls.length + h.ctx._compactCalls.length, 0);
});

test("compact 先确认带用量，下一轮结束才做，aborted、用户消息、切换或关闭都丢掉", async () => {
  let h = await setup();
  let answer = await h.run({ action: "compact", value: " 保留要点 " });
  assert.equal(answer, COMPACT_QUEUED);
  assert.equal(h.ctx.ui.prompts.at(-1).title, "压缩上下文");
  assert.equal(h.ctx.ui.prompts.at(-1).body, `${COMPACT_WARNING}\n上下文 12.3 万 / 40 万（31%）`);
  assert.deepEqual(h.ctx.ui.prompts.at(-1).options, { blockedKind: "permission" });
  assert.equal(h.ctx._compactCalls.length, 0);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 1);
  assert.equal(h.ctx._compactCalls[0].customInstructions, "保留要点");
  h = await setup({ answer: false });
  assert.equal(await h.run({ action: "compact", value: "x" }), SESSION_DECLINED);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 0);
  h = await setup({ hasUI: false });
  assert.equal(await h.run({ action: "compact", value: "x" }), SESSION_NO_UI);
  h = await setup();
  await h.run({ action: "compact", value: "x" });
  await h.pi.fire("agent_settled", { aborted: true }, h.ctx);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "x" });
  await h.pi.fire("input", { source: "interactive" }, h.ctx);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "x" });
  await h.pi.fire("session_shutdown", {}, h.ctx);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 0);
});

test("压缩完成只接一轮；用户消息、排队或非空闲不接；错误通知不重试", async () => {
  let h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  let opts = h.ctx._compactCalls[0];
  opts.onComplete({});
  assert.deepEqual(h.pi.state.sent, [{
    message: { customType: COMPACT_CONTINUE_TYPE, content: COMPACT_CONTINUE, display: false },
    options: { triggerTurn: true },
  }]);
  opts.onComplete({});
  assert.equal(h.pi.state.sent.length, 1);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  await h.pi.fire("input", { source: "interactive" }, h.ctx);
  h.ctx._compactCalls[0].onComplete({});
  assert.equal(h.pi.state.sent.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  h.ctx._pending = true;
  h.ctx._compactCalls[0].onComplete({});
  assert.equal(h.pi.state.sent.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  h.ctx._idle = false;
  h.ctx._compactCalls[0].onComplete({});
  assert.equal(h.pi.state.sent.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  await h.pi.fire("agent_start", {}, h.ctx);
  h.ctx._compactCalls[0].onComplete({});
  assert.equal(h.pi.state.sent.length, 0);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  h.ctx._compactCalls[0].onError(new Error("Nothing to compact (session too small)"));
  assert.equal(h.pi.state.sent.length, 0);
  assert.equal(h.ctx.ui.notices.length, 1);
  assert.match(h.ctx.ui.notices[0].message, /太少|压缩/);
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  assert.equal(h.ctx._compactCalls.length, 1);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  h.ctx._compactCalls[0].onError(new Error("boom"));
  assert.match(h.ctx.ui.notices[0].message, /boom/);
  h = await setup();
  await h.run({ action: "compact", value: "保留" });
  await h.pi.fire("agent_settled", { aborted: false }, h.ctx);
  h.ctx._compactCalls[0].onError(new Error("Compaction cancelled"));
  assert.equal(h.ctx.ui.notices.length, 0);
  assert.equal(h.pi.state.sent.length, 0);
});

function tempState(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oxherd-session-"));
  const old = process.env.XHARNESS_STATE_DIR;
  process.env.XHARNESS_STATE_DIR = root;
  t.after(() => {
    if (old === undefined) delete process.env.XHARNESS_STATE_DIR; else process.env.XHARNESS_STATE_DIR = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}
async function quotaServer(t, handler) {
  const srv = http.createServer((req, res) => {
    if (req.url === "/api/x-harness/quota") return handler(req, res);
    reply(res, 404, { error: "not found" });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  return "http://127.0.0.1:" + srv.address().port;
}
function writeGateway(root, url) {
  fs.mkdirSync(path.join(root, "ui-control"), { recursive: true });
  fs.writeFileSync(path.join(root, "ui-control", "gateway.json"), JSON.stringify({ url, key: "k".repeat(64) }));
}

test("usage 文字：上下文、当前账号先、本地重置时间、失败保留上下文、最多 12 行", async (t) => {
  const root = tempState(t);
  const localReset = new Date(2030, 0, 1, 14, 30, 0).getTime();
  const services = [
    { id: "openai-codex", name: "ChatGPT", kind: "window", windows: [{ id: "weekly", percent: 45, resetsAt: localReset, limited: false }] },
    { id: "anthropic", name: "Claude", kind: "window", windows: [{ id: "rolling", label: "5 小时", percent: 31, resetsAt: localReset, limited: false }] },
    { id: "deepseek", kind: "balance", balance: { amount: 12.34, currency: "CNY", available: true } },
  ];
  writeGateway(root, await quotaServer(t, (_req, res) => reply(res, 200, { services })));
  const pi = makePi();
  const session = createSession(pi.api);
  const ctx = makeCtx({ current: model("anthropic", "claude-sonnet-4-5") });
  const text = await session.usage(ctx);
  const lines = text.split("\n");
  assert.equal(lines[0], "上下文 12.3 万 / 40 万（31%）");
  assert.ok(lines[1].startsWith("Claude ") && lines[1].includes("5 小时 已用 31%") && lines[1].includes("14:30 重置"), lines[1]);
  assert.ok(lines[2].startsWith("ChatGPT ") && lines[2].includes("本周 已用 45%"), lines[2]);
  assert.ok(lines[3].startsWith("DeepSeek ") && lines[3].includes("余额 ￥12.34"), lines[3]);
  writeGateway(root, await quotaServer(t, (_req, res) => reply(res, 500, { error: "额度服务暂时不可用" })));
  const failed = (await session.usage(ctx)).split("\n");
  assert.equal(failed[0], "上下文 12.3 万 / 40 万（31%）");
  assert.ok(failed[1].includes("额度读取失败") && failed[1].includes("额度服务暂时不可用"), failed[1]);
  const many = Array.from({ length: 15 }, (_, i) => ({ id: "p" + i, name: "P" + i, kind: "window", windows: [{ id: "weekly", percent: 10, resetsAt: localReset, limited: false }] }));
  writeGateway(root, await quotaServer(t, (_req, res) => reply(res, 200, { services: many })));
  const capped = (await session.usage(ctx)).split("\n");
  assert.equal(capped.length, 12);
  assert.ok(capped.at(-1).includes("账号没有列出"), capped.at(-1));
});

test("models 文字：当前模型和档位在前，格式固定，最多列 30 个并写明还有几个，遵守 scopedModels", async () => {
  const models = [model("faux", "faux-model", "Faux Model", 1000000)];
  for (let i = 2; i <= 35; i += 1) models.push(model("faux", "faux-" + i, "Faux " + i, 128000));
  const pi = makePi();
  const session = createSession(pi.api);
  pi.state.level = "high";
  const ctx = makeCtx({ models, current: models[0], level: "high" });
  const text = session.models(ctx);
  const lines = text.split("\n");
  assert.equal(lines[0], "当前：faux/faux-model（Faux Model，上下文 100 万），思考档位 high");
  assert.equal(lines[1], "faux/faux-2（Faux 2，上下文 12.8 万）");
  assert.equal(lines.length, 32);
  assert.equal(lines.at(-1), "还有 4 个没有列出，直接写名字也能换。");
  assert.ok(!lines.slice(1).some((line) => line.startsWith("faux/faux-model（")));
  ctx.scopedModels = [{ model: models[0] }, { model: models[1] }];
  const scoped = session.models(ctx).split("\n");
  assert.equal(scoped.length, 2);
  assert.equal(scoped[1], "faux/faux-2（Faux 2，上下文 12.8 万）");
});

test("oxherd_look 分派 usage 和 models，未知 what 列出新项", async (t) => {
  const root = tempState(t);
  writeGateway(root, await quotaServer(t, (_req, res) => reply(res, 200, {
    services: [{ id: "anthropic", name: "Claude", kind: "window", windows: [{ id: "rolling", percent: 31, resetsAt: new Date(2030, 0, 1, 14, 30).getTime() }] }],
  })));
  const pi = makePi();
  registerOxherdTools(pi.api);
  const look = pi.tools.get("oxherd_look");
  const ctx = makeCtx({ current: model("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5", 400000) });
  const usage = textOf(await look.execute("c1", { what: "usage" }, undefined, undefined, ctx));
  assert.ok(usage.startsWith("上下文 12.3 万 / 40 万（31%）\nClaude "), usage);
  const listed = textOf(await look.execute("c2", { what: "models" }, undefined, undefined, ctx));
  assert.ok(listed.startsWith("当前：anthropic/claude-sonnet-4-5（Claude Sonnet 4.5，上下文 40 万），思考档位 off"), listed);
  const bad = textOf(await look.execute("c3", { what: "nope" }, undefined, undefined, ctx));
  assert.ok(bad.includes("usage") && bad.includes("models"), bad);
});
