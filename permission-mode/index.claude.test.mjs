// extensions/permission-mode/index.claude.test.mjs
// 标准确认模式下 codemode 脚本只确认一次。Run: node --test extensions/permission-mode/index.claude.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const typeboxSource = `
const leaf = (kind, extra = {}) => ({ kind, ...extra });
export const Type = {
  Object: (properties) => ({ kind: "object", properties }),
  Array: (items, opts = {}) => ({ kind: "array", items, ...opts }),
  Union: (anyOf) => ({ kind: "union", anyOf }),
  Literal: (value) => ({ kind: "literal", value }),
  Optional: (schema) => ({ ...schema, optional: true }),
  String: (opts) => leaf("string", opts),
  Number: (opts) => leaf("number", opts),
  Boolean: (opts) => leaf("boolean", opts),
};
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    return nextResolve(specifier, context);
  },
});
const { default: permissionModeExtension } = await import("./index.ts");

function setup(answers, events) {
  const handlers = new Map();
  const commands = new Map();
  const pi = new Proxy({}, {
    get(_target, key) {
      if (key === "on") return (name, fn) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); };
      if (key === "events") return events;
      if (key === "registerCommand") return (name, spec) => { commands.set(name, spec); };
      return () => undefined;
    },
  });
  permissionModeExtension(pi);
  const prompts = [];
  const ctx = {
    hasUI: true,
    ui: { confirm: async (title, body) => { prompts.push({ title, body }); return answers.shift() ?? false; }, notify() {}, setStatus() {} },
    sessionManager: { getEntries: () => [], getSessionId: () => "s1" },
  };
  const emit = async (name, event) => { let out; for (const fn of handlers.get(name) ?? []) out = await fn(event, ctx); return out; };
  return { commands, ctx, prompts, emit };
}

async function confirmMode(s) {
  await s.commands.get("perm").handler("confirm", s.ctx);
}

test("批准 codemode 后，脚本里的 write 与 bash 不再弹确认", async () => {
  const s = setup([true]);
  await confirmMode(s);
  assert.equal(await s.emit("tool_call", { toolName: "codemode", toolCallId: "outer-1", input: { code: "await write({path:'a.txt'})" } }), undefined);
  assert.equal(s.prompts.length, 1);
  assert.ok(s.prompts[0].body.includes("await write({path:'a.txt'})"), "确认框里显示脚本内容");
  assert.equal(await s.emit("tool_call", { toolName: "write", toolCallId: "inner-1", parentToolCallId: "outer-1", input: { path: "a.txt" } }), undefined);
  assert.equal(await s.emit("tool_call", { toolName: "bash", toolCallId: "inner-2", parentToolCallId: "outer-1", input: { command: "echo hi" } }), undefined);
  assert.equal(s.prompts.length, 1, "内层调用没有再次确认");
});

test("脚本里用到操作 Oxherd 的工具时不问整段脚本，里面的每一步单独问", async () => {
  const s = setup([true, false]);
  await confirmMode(s);
  assert.equal(await s.emit("tool_call", { toolName: "codemode", toolCallId: "outer-ui", input: { code: "await tools.oxherd_page({steps:[{click:9}]}); await tools.bash({command:'x'})" } }), undefined);
  assert.equal(s.prompts.length, 0);
  assert.equal(await s.emit("tool_call", { toolName: "oxherd_page", toolCallId: "in-1", parentToolCallId: "outer-ui", input: { steps: [{ click: 9 }] } }), undefined);
  assert.equal((await s.emit("tool_call", { toolName: "bash", toolCallId: "in-2", parentToolCallId: "outer-ui", input: { command: "x" } }))?.block, true);
  assert.deepEqual(s.prompts.map((x) => x.title), ["确认执行：oxherd_page", "确认执行：bash"]);
});

test("拒绝 codemode 后，即使内层调用到达也仍要确认", async () => {
  const s = setup([false, false]);
  await confirmMode(s);
  const outer = await s.emit("tool_call", { toolName: "codemode", toolCallId: "outer-2", input: { code: "x" } });
  assert.equal(outer?.block, true);
  const inner = await s.emit("tool_call", { toolName: "write", toolCallId: "inner-3", parentToolCallId: "outer-2", input: { path: "b.txt" } });
  assert.equal(inner?.block, true);
  assert.equal(s.prompts.length, 2);
});

test("别的父调用编号、没有父编号的普通写入都照常确认", async () => {
  const s = setup([true, true, true]);
  await confirmMode(s);
  await s.emit("tool_call", { toolName: "codemode", toolCallId: "outer-3", input: { code: "y" } });
  await s.emit("tool_call", { toolName: "write", toolCallId: "w1", parentToolCallId: "outer-unknown", input: { path: "c.txt" } });
  await s.emit("tool_call", { toolName: "write", toolCallId: "w2", input: { path: "d.txt" } });
  assert.equal(s.prompts.length, 3);
});

test("只读模式下批准过的父编号也不放行内层写入", async () => {
  const s = setup([true]);
  await confirmMode(s);
  await s.emit("tool_call", { toolName: "codemode", toolCallId: "outer-4", input: { code: "z" } });
  await s.commands.get("perm").handler("readonly", s.ctx);
  const inner = await s.emit("tool_call", { toolName: "write", toolCallId: "w3", parentToolCallId: "outer-4", input: { path: "e.txt" } });
  assert.equal(inner?.block, true);
});

test("参数看不懂的工具，确认框和拦截原因写登记它的扩展给的说明；没人答就写参数", async () => {
  const asked = [];
  const events = { emit(channel, query) { if (channel === "xh:tool-summary" && query.toolName === "page_do") { asked.push(query.sessionId); query.summary = "在 example.com 点击“按钮 允许”"; } } };
  const s = setup([true, true], events);
  await confirmMode(s);
  await s.emit("tool_call", { toolName: "page_do", toolCallId: "p1", input: { steps: [{ click: 1 }] } });
  await s.emit("tool_call", { toolName: "write", toolCallId: "p2", input: { path: "e.txt" } });
  assert.deepEqual(asked, ["s1"]);
  assert.ok(s.prompts[0].body.includes("在 example.com 点击“按钮 允许”"));
  assert.ok(!s.prompts[0].body.includes("steps"));
  assert.ok(s.prompts[1].body.includes("write: e.txt"));
  await s.commands.get("perm").handler("readonly", s.ctx);
  const blocked = await s.emit("tool_call", { toolName: "page_do", toolCallId: "p3", input: { steps: [{ click: 1 }] } });
  assert.match(blocked.reason, /点击“按钮 允许”/);
});

test("自己会弹确认框的工具：标准确认时不再问一遍，只读规划时照样拦下", async () => {
  const s = setup([]);
  await confirmMode(s);
  assert.equal(await s.emit("tool_call", { toolName: "oxherd_kit", toolCallId: "k1", input: { action: "remove" } }), undefined);
  assert.equal(s.prompts.length, 0);
  await s.commands.get("perm").handler("readonly", s.ctx);
  assert.equal((await s.emit("tool_call", { toolName: "oxherd_kit", toolCallId: "k2", input: { action: "remove" } }))?.block, true);
});
