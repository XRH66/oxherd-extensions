// extensions/checkpoint/checkpoint.test.mjs
// One snapshot per user request (gate continuations), aborted turns commit at agent_settled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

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
/** Pi is installed globally, not as a local dependency; use the real package so tests do not invent a diff. */
function findPiEntry() {
  const roots = [process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules")];
  try {
    roots.push(execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {}
  for (const root of roots) {
    const entry = root && path.join(root, "@earendil-works", "pi-coding-agent", "dist", "index.js");
    if (entry && fs.existsSync(entry)) return entry;
  }
  return null;
}
const piEntry = findPiEntry();
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox" && !context.parentURL?.includes("node_modules")) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    }
    if (specifier === "@earendil-works/pi-coding-agent" && piEntry) {
      try {
        return nextResolve(specifier, context);
      } catch {
        return { shortCircuit: true, url: pathToFileURL(piEntry).href };
      }
    }
    return nextResolve(specifier, context);
  },
});
const { default: checkpointExtension } = await import("./index.ts");
const { resolveToolPath, toolPathCandidates } = await import("./toolPath.ts");

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "checkpoint-test-"));
}

function createHarness(cwd, { confirm = () => true, sessionId, storeRoot, session, appendEntry } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const appended = [];
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    appendEntry(customType, data) {
      appended.push({ customType, data });
      if (appendEntry) return appendEntry(customType, data);
      if (session) return session.appendEntry(customType, data);
    },
  };
  checkpointExtension(pi, { storeRoot });
  const notifications = [];
  const prompts = [];
  let calls = 0;
  const sessionManager = session?.manager ?? (sessionId ? { getSessionFile: () => "session.jsonl", getSessionId: () => sessionId } : undefined);
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      notify: (msg, level) => notifications.push({ msg, level }),
      confirm: async (title, body) => {
        prompts.push({ title, body });
        return confirm();
      },
    },
    ...(sessionManager ? { sessionManager } : {}),
  };
  async function emit(event, payload = {}, useCtx = ctx) {
    let result;
    for (const handler of handlers.get(event) ?? []) {
      const r = await handler(payload, useCtx);
      if (r !== undefined) result = r;
    }
    return result;
  }
  async function list() {
    const tool = tools.get("checkpoint_list");
    assert.ok(tool, "checkpoint_list should be registered");
    return tool.execute();
  }
  async function restore(checkpointId, useCtx = ctx) {
    const tool = tools.get("checkpoint_restore");
    assert.ok(tool, "checkpoint_restore should be registered");
    return tool.execute("restore", { checkpointId }, undefined, () => {}, useCtx);
  }
  /** outcome: "ok" writes the file, "fail" runs without changing it, "blocked" never runs. */
  async function writeViaTool(toolName, relPath, newContent, outcome = "ok", details) {
    const toolCallId = `call-${(calls += 1)}`;
    await emit("tool_call", { toolName, toolCallId, input: { path: relPath } }, ctx);
    if (outcome === "ok") fs.writeFileSync(path.resolve(cwd, relPath), newContent, "utf8");
    let result;
    if (outcome !== "blocked") result = await emit("tool_result", { toolName, toolCallId, isError: outcome !== "ok", details }, ctx);
    await emit("tool_execution_end", { toolName, toolCallId, isError: outcome !== "ok" }, ctx);
    return result;
  }
  /** One user request that writes the given files. */
  async function round(files) {
    await emit("before_agent_start");
    for (const [name, content] of Object.entries(files)) await writeViaTool("write", name, content);
    await emit("agent_settled");
  }
  const rewind = async (args) => {
    await commands.get("rewind").handler(args, ctx);
    return notifications.at(-1);
  };
  return { emit, list, restore, writeViaTool, round, rewind, ctx, notifications, prompts, appended };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15));

/** 只实现检查点用到的会话树查询与追加，记录带父子关系，时间按真实时钟。 */
function createSession() {
  const entries = [];
  const byId = new Map();
  let leafId = null;
  let nextId = 1;
  function append(entry) {
    const full = { id: `e${nextId++}`, parentId: leafId, timestamp: new Date().toISOString(), ...entry };
    entries.push(full);
    byId.set(full.id, full);
    leafId = full.id;
    return full.id;
  }
  const manager = {
    getSessionFile: () => "session.jsonl",
    getSessionId: () => "s1",
    getLeafId: () => leafId,
    getEntry: (id) => byId.get(id),
    getBranch: (fromId) => {
      const path = [];
      const seen = new Set();
      let cursor = fromId ?? leafId;
      while (cursor && !seen.has(cursor)) {
        seen.add(cursor);
        const entry = byId.get(cursor);
        if (!entry) break;
        path.push(entry);
        cursor = entry.parentId;
      }
      return path.reverse();
    },
    getEntries: () => [...entries],
  };
  return {
    manager,
    entries,
    appendEntry(customType, data) {
      return append({ type: "custom", customType, data });
    },
    appendUser(text = "") {
      return append({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
    },
    appendAssistant(text = "") {
      return append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
    },
    moveLeaf(id) {
      leafId = id;
    },
  };
}

/** 一次完整的用户轮次：检查点先建立，再写入用户消息、改文件，最后收轮。 */
async function userRound(h, session, text, files = {}) {
  await tick();
  await h.emit("before_agent_start", { messageType: "user", message: { content: text } }, h.ctx);
  const userId = session.appendUser(text);
  for (const [name, content] of Object.entries(files)) await h.writeViaTool("write", name, content);
  session.appendAssistant();
  await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
  return userId;
}

test("门禁续跑：同一用户请求内多次 agent_end 只产生一个快照", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    // Gate continuation re-enters the agent loop for the same user request.
    await h.emit("before_agent_start", { messageType: "custom", message: { content: "[SETTLE_GATE 1/3]" } }, h.ctx);
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);

    const listed = await h.list();
    assert.equal(listed.details.count, 1, "one user request must produce exactly one snapshot");
    assert.deepEqual(listed.details.ids, [1]);
    const text = listed.content.map((b) => b.text).join("\n");
    assert.match(text, /#1 /);
    assert.match(text, /2 个文件/);
    assert.match(text, /a\.txt/);
    assert.match(text, /b\.txt/);

    const restored = await h.restore(1);
    assert.equal(restored.details.ok, true);
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "A0");
    assert.equal(fs.readFileSync(path.join(dir, "b.txt"), "utf8"), "B0");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent_end 不再提交：中间 agent_end 不切分快照", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_end", { type: "agent_end" }, h.ctx);
    const beforeSettled = await h.list();
    assert.equal(beforeSettled.details.count, 1, "agent_end must not split the snapshot");
    assert.match(beforeSettled.content.map((b) => b.text).join("\n"), /2 个文件/);
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    const afterSettled = await h.list();
    assert.equal(afterSettled.details.count, 1);
    assert.deepEqual(afterSettled.details.ids, [1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("中止的一轮也提交：agent_settled 带 aborted 仍提交快照并关闭当前轮", async () => {
  const dir = makeDir();
  try {
    fs.writeFileSync(path.join(dir, "a.txt"), "A0", "utf8");
    fs.writeFileSync(path.join(dir, "b.txt"), "B0", "utf8");
    const h = createHarness(dir);
    await h.emit("session_start", {}, h.ctx);
    await h.emit("before_agent_start", { messageType: "user", message: { content: "go" } }, h.ctx);
    await h.writeViaTool("write", "a.txt", "A1");
    await h.emit("agent_settled", { type: "agent_settled", aborted: true }, h.ctx);
    // After the aborted request settled, a later file edit starts a new snapshot instead of joining #1.
    await h.writeViaTool("edit", "b.txt", "B1");
    await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
    const listed = await h.list();
    assert.equal(listed.details.count, 2);
    assert.deepEqual(listed.details.ids, [1, 2]);
    const text = listed.content.map((b) => b.text).join("\n");
    assert.match(text, /#1 [^\n]*1 个文件: a\.txt/);
    assert.match(text, /#2 [^\n]*1 个文件: b\.txt/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function withDir(name, body) {
  test(name, async () => {
    const dir = makeDir();
    const read = (file) => fs.readFileSync(path.join(dir, file), "utf8");
    const write = (file, content) => fs.writeFileSync(path.join(dir, file), content);
    const exists = (file) => fs.existsSync(path.join(dir, file));
    try {
      await body({ dir, read, write, exists });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

withDir("被拦下或失败的写入不留检查点，用户自建的同名文件不会被删", async ({ dir, read, write }) => {
  const h = createHarness(dir);
  await h.writeViaTool("write", "note.md", "", "blocked");
  await h.writeViaTool("edit", "note.md", "", "fail");
  await h.emit("agent_settled");
  assert.equal((await h.list()).details.count, 0);
  write("note.md", "用户自己写的");
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(read("note.md"), "用户自己写的");
});

withDir("写到一半失败的文件照样能回滚", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("tool_call", { toolName: "write", toolCallId: "x", input: { path: "a.txt" } });
  write("a.txt", "A");
  await h.emit("tool_result", { toolName: "write", toolCallId: "x", isError: true });
  await h.emit("agent_settled");
  await h.rewind("last");
  assert.equal(read("a.txt"), "A0");
});

withDir("write 成功返回行数：新文件按空内容算，原样写入为 0/0", async ({ dir }) => {
  const h = createHarness(dir);
  const fresh = await h.writeViaTool("write", "new.txt", "a\nb\n");
  assert.deepEqual(fresh.details, { lineStats: { added: 2, removed: 0 } });
  const same = await h.writeViaTool("write", "new.txt", "a\nb\n");
  assert.deepEqual(same.details, { lineStats: { added: 0, removed: 0 } });
});

withDir("write 覆盖时内容行以 -- 或 ++ 开头也照常计数", async ({ dir, write }) => {
  write("flags.txt", "one\n--old\nthree\n");
  const h = createHarness(dir);
  const result = await h.writeViaTool("write", "flags.txt", "one\n--new\nthree\n++plus\n");
  assert.deepEqual(result.details, { lineStats: { added: 2, removed: 1 } });
});

withDir("二进制或超过 1 MB 时不给行数", async ({ dir, write }) => {
  const big = "x\n".repeat(600_000);
  write("old.bin", Buffer.from("old\0bin"));
  write("big.txt", big);
  const h = createHarness(dir);
  for (const [file, content] of [["new.bin", Buffer.from("new\0bin")], ["old.bin", "text\n"], ["new-big.txt", big], ["big.txt", "small\n"]]) {
    assert.equal(await h.writeViaTool("write", file, content), undefined, file);
  }
});

withDir("改动行太多就不算，免得卡住会话服务；大文件里只改几行、新建大文件照常算", async ({ dir, write }) => {
  const lines = (mark, from = 0) => Array.from({ length: 5000 }, (_, i) => (i >= from ? mark : "") + "line " + i + "\n").join("");
  write("all.txt", lines("old "));
  write("few.txt", lines(""));
  const h = createHarness(dir);
  assert.equal(await h.writeViaTool("write", "all.txt", lines("new ")), undefined);
  assert.deepEqual((await h.writeViaTool("write", "few.txt", lines("x", 4990))).details, { lineStats: { added: 10, removed: 10 } });
  assert.deepEqual((await h.writeViaTool("write", "fresh.txt", lines(""))).details, { lineStats: { added: 5000, removed: 0 } });
});

withDir("write 保留原有 details；edit 和失败的 write 原样返回", async ({ dir, write }) => {
  write("a.txt", "old\n");
  write("b.txt", "old\n");
  const h = createHarness(dir);
  const original = { patch: "keep", extra: { ok: true } };
  const result = await h.writeViaTool("write", "a.txt", "new\n", "ok", original);
  assert.deepEqual(result.details, { patch: "keep", extra: { ok: true }, lineStats: { added: 1, removed: 1 } });
  assert.deepEqual(original, { patch: "keep", extra: { ok: true } });
  assert.equal(await h.writeViaTool("edit", "b.txt", "new\n", "ok", { patch: "x" }), undefined);
  assert.equal(await h.writeViaTool("write", "b.txt", "new\n", "fail", { old: true }), undefined);
});

withDir("路径有多个候选且分不清写的是哪个时不给行数", async ({ dir, write }) => {
  const h = createHarness(dir);
  await h.emit("tool_call", { toolName: "write", toolCallId: "amb", input: { path: "@a.txt" } });
  write("@a.txt", "one\n");
  write("a.txt", "two\n");
  assert.equal(await h.emit("tool_result", { toolName: "write", toolCallId: "amb", isError: false }), undefined);
  await h.emit("tool_call", { toolName: "write", toolCallId: "clear", input: { path: "@b.txt" } });
  write("@b.txt", "one\n");
  const clear = await h.emit("tool_result", { toolName: "write", toolCallId: "clear", isError: false });
  assert.deepEqual(clear.details, { lineStats: { added: 1, removed: 0 } });
});

withDir("回到较早的检查点连同后面的一起回滚，用过的检查点作废，可以撤销", async ({ dir, read, write, exists }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1" });
  await h.round({ "a.txt": "A2", "b.txt": "B" });
  await h.rewind("1");
  assert.match(h.prompts[0].body, /后续的 #2 一并回滚/);
  assert.match(h.prompts[0].body, /删除新建文件：b\.txt/);
  assert.equal(read("a.txt"), "A0");
  assert.equal(exists("b.txt"), false);
  assert.equal((await h.rewind("last")).level, "warning", "没有剩下的检查点");
  assert.equal(read("a.txt"), "A0");

  await h.rewind("undo");
  assert.equal(read("a.txt"), "A2");
  assert.equal(read("b.txt"), "B");
  assert.deepEqual((await h.list()).details.ids, [1, 2]);
  await h.rewind("last");
  assert.equal(read("a.txt"), "A1");
  await h.rewind("last");
  assert.equal(read("a.txt"), "A0");
});

withDir("用户手改过的文件会在确认框里点名，回滚后还能找回", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  write("b.txt", "B0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1", "b.txt": "B1" });
  write("a.txt", "手改");
  await h.rewind("last");
  assert.match(h.prompts[0].body, /还原：a\.txt（⚠ 智能体修改后存在其他改动/);
  assert.match(h.prompts[0].body, /还原：b\.txt$/m);
  await h.rewind("undo");
  assert.equal(read("a.txt"), "手改");
});

withDir("两轮之间的手改也会点名", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir, { confirm: () => false });
  await h.round({ "a.txt": "A1" });
  write("a.txt", "手改");
  await h.round({ "a.txt": "A2" });
  await h.rewind("1");
  assert.match(h.prompts[0].body, /a\.txt（⚠/);
  await h.rewind("2");
  assert.doesNotMatch(h.prompts[1].body, /⚠/);
});

withDir("等待确认时文件又变了就不回滚", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir, { confirm: () => { write("a.txt", "刚改的"); return true; } });
  await h.round({ "a.txt": "A1" });
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(read("a.txt"), "刚改的");
});

withDir("大文件和命令改动不在检查点里，列表、确认框和结果都说明", async ({ dir, read, write }) => {
  write("big.bin", Buffer.alloc(5 * 1024 * 1024 + 1));
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("before_agent_start");
  await h.writeViaTool("write", "big.bin", "小了");
  await h.writeViaTool("write", "a.txt", "A1");
  await h.emit("tool_result", { toolName: "bash", toolCallId: "sh", isError: false });
  await h.emit("agent_settled");
  assert.match((await h.list()).content[0].text, /big\.bin \(未备份：超过 5 MB\)/);
  const notice = await h.rewind("last");
  for (const text of [h.prompts[0].body, notice.msg]) {
    assert.match(text, /不会回滚：big\.bin（超过 5 MB）/);
    assert.match(text, /运行过 1 条命令/);
  }
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("big.bin"), "小了");
});

withDir("路径按 Pi 的写法理解：@、/c/ 和 ~", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  const shell = path.join(dir, "a.txt").replace(/^([A-Z]):/i, (_all, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
  for (const spelled of ["@a.txt", ...(process.platform === "win32" ? [shell] : []), "~/" + path.relative(os.homedir(), path.join(dir, "a.txt")).replaceAll("\\", "/")]) {
    await h.emit("tool_call", { toolName: "write", toolCallId: spelled, input: { path: spelled } });
    write("a.txt", "A1");
    await h.emit("tool_result", { toolName: "write", toolCallId: spelled, isError: false });
    await h.emit("agent_settled");
    const notice = await h.rewind("last");
    assert.equal(read("a.txt"), "A0", spelled);
    assert.equal(notice.level, "info");
  }
});

withDir("内容已经一样时按警告提示，不弹确认框", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.round({ "a.txt": "A1" });
  write("a.txt", "A0");
  assert.equal((await h.rewind("last")).level, "warning");
  assert.equal(h.prompts.length, 0);
});

withDir("重新打开会话后检查点还在，切换分支不清空，别的会话看不到", async ({ dir, read, write }) => {
  const storeRoot = path.join(dir, "store");
  write("a.txt", "A0");
  const first = createHarness(dir, { sessionId: "s1", storeRoot });
  await first.emit("session_start");
  await first.round({ "a.txt": "A1" });
  await first.emit("session_tree");
  assert.equal((await first.list()).details.count, 1);

  const other = createHarness(dir, { sessionId: "s2", storeRoot });
  await other.emit("session_start");
  assert.equal((await other.list()).details.count, 0);

  const again = createHarness(dir, { sessionId: "s1", storeRoot });
  await again.emit("session_start");
  await again.round({ "a.txt": "A2" });
  assert.deepEqual((await again.list()).details.ids, [1, 2]);
  await again.rewind("1");
  assert.equal(read("a.txt"), "A0");

  const third = createHarness(dir, { sessionId: "s1", storeRoot });
  await third.emit("session_start");
  await third.rewind("undo");
  assert.equal(read("a.txt"), "A2");
});

withDir("留底只保留还用得到的内容", async ({ dir, write }) => {
  const storeRoot = path.join(dir, "store");
  write("a.txt", "0");
  const h = createHarness(dir, { sessionId: "s1", storeRoot });
  await h.emit("session_start");
  for (let i = 1; i <= 33; i += 1) await h.round({ "a.txt": String(i) });
  assert.equal((await h.list()).details.count, 30);
  await h.round({ "a.txt": "x" });
  assert.ok(fs.readdirSync(path.join(storeRoot, "s1", "blobs")).length <= 31);
});

withDir("session_tree 后补一条 xh-tree-position 记录", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("session_start");
  await h.emit("before_agent_start");
  await h.writeViaTool("write", "a.txt", "A1");
  await h.emit("session_tree", { type: "session_tree", oldLeafId: "old", newLeafId: "new" });
  assert.deepEqual(h.appended, [{ customType: "xh-tree-position", data: {} }]);
  assert.equal((await h.list()).details.count, 1, "closeTurn 和 save 照旧执行");
});

withDir("session_tree 带总结记录或位置没变时不补记录", async ({ dir, write }) => {
  write("a.txt", "A0");
  const h = createHarness(dir);
  await h.emit("session_start");
  await h.emit(
    "session_tree",
    { type: "session_tree", oldLeafId: "old", newLeafId: "summary", summaryEntry: { id: "summary", type: "branch_summary" } },
  );
  await h.emit("session_tree", { type: "session_tree", oldLeafId: "old", newLeafId: "old" });
  assert.equal(h.appended.length, 0);
});

withDir("补记录失败不影响退回", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  let attempts = 0;
  const h = createHarness(dir, {
    appendEntry: () => {
      attempts += 1;
      throw new Error("会话文件不可写");
    },
  });
  await h.emit("session_start");
  await h.emit("before_agent_start");
  await h.writeViaTool("write", "a.txt", "A1");
  await h.emit("session_tree", { type: "session_tree", oldLeafId: "old", newLeafId: "new" });
  assert.equal(attempts, 1);
  assert.equal((await h.list()).details.count, 1);
  await h.rewind("last");
  assert.equal(read("a.txt"), "A0");
});

withDir("按消息回滚：本轮及后续轮次一起还原，撤销走现有流程", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  write("b.txt", "B0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot: path.join(dir, "store") });
  await h.emit("session_start");
  const u1 = await userRound(h, session, "第一次", { "a.txt": "A1" });
  const u2 = await userRound(h, session, "第二次", { "b.txt": "B1" });
  const notice = await h.rewind(`message ${u1}`);
  assert.equal(notice.level, "info");
  assert.match(h.prompts[0].title, /确认回滚检查点 #1/);
  assert.match(h.prompts[0].body, /后续的 #2 一并回滚/);
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("b.txt"), "B0");
  assert.deepEqual((await h.list()).details.ids, []);
  await h.rewind("undo");
  assert.equal(read("a.txt"), "A1");
  assert.equal(read("b.txt"), "B1");
  assert.deepEqual((await h.list()).details.ids, [1, 2]);

  const own = await h.rewind(`message ${u2}`);
  assert.equal(own.level, "info");
  assert.match(h.prompts[2].title, /确认回滚检查点 #2/);
  assert.doesNotMatch(h.prompts[2].body, /后续的/);
  assert.equal(read("a.txt"), "A1");
  assert.equal(read("b.txt"), "B0");
});

withDir("按消息回滚：更早的消息那轮没改文件，只还原后面的轮次", async ({ dir, read, write }) => {
  write("c.txt", "C0");
  write("a.txt", "A0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot: path.join(dir, "store") });
  await h.emit("session_start");
  await userRound(h, session, "先改一次", { "c.txt": "C1" });
  const earlier = await userRound(h, session, "这轮只聊天", {});
  await userRound(h, session, "这轮改文件", { "a.txt": "A1" });
  assert.deepEqual((await h.list()).details.ids, [1, 3], "没改文件的轮次不占列表里的检查点");
  const notice = await h.rewind(`message ${earlier}`);
  assert.equal(notice.level, "info");
  assert.match(h.prompts[0].title, /确认回滚检查点 #3/);
  assert.match(h.prompts[0].body, /还原：a\.txt/);
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("c.txt"), "C1", "更早之前的改动不还原");
});

withDir("按消息回滚：消息已不在当前分支上仍可还原", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  write("b.txt", "B0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot: path.join(dir, "store") });
  await h.emit("session_start");
  const u1 = await userRound(h, session, "第一步", { "a.txt": "A1" });
  await userRound(h, session, "第二步", { "b.txt": "B1" });
  const oldLeaf = session.manager.getLeafId();
  const before = session.manager.getEntry(u1).parentId;
  session.moveLeaf(before);
  await h.emit("session_tree", { type: "session_tree", oldLeafId: oldLeaf, newLeafId: before });
  assert.equal(session.manager.getBranch().some((entry) => entry.id === u1), false);
  const notice = await h.rewind(`message ${u1}`);
  assert.equal(notice.level, "info");
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("b.txt"), "B0");
});

withDir("按消息回滚：一轮中途送达的消息与前一条共用快照，不部分还原", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  write("b.txt", "B0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot: path.join(dir, "store") });
  await h.emit("session_start");
  await tick();
  await h.emit("before_agent_start", { messageType: "user", message: { content: "第一条" } }, h.ctx);
  const u1 = session.appendUser("第一条");
  session.appendAssistant("先写 a");
  await h.writeViaTool("write", "a.txt", "A1");
  const mid = session.appendUser("中途插话");
  session.appendAssistant("收尾");
  await h.emit("agent_settled", { type: "agent_settled", aborted: false }, h.ctx);
  await userRound(h, session, "下一轮", { "b.txt": "B1" });
  assert.deepEqual((await h.list()).details.ids, [1, 2]);

  const notice = await h.rewind(`message ${mid}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.msg, "该消息与前一条消息共用快照，无法单独还原");
  assert.equal(h.prompts.length, 0);
  assert.equal(read("a.txt"), "A1");
  assert.equal(read("b.txt"), "B1", "不拿后面的轮次来部分还原");

  const owner = await h.rewind(`message ${u1}`);
  assert.equal(owner.level, "info");
  assert.equal(read("a.txt"), "A0");
  assert.equal(read("b.txt"), "B0");
});

withDir("按消息回滚：旧格式检查点按时间匹配", async ({ dir, read, write }) => {
  const storeRoot = path.join(dir, "store");
  write("a.txt", "A0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot });
  await h.emit("session_start");
  const earlier = await userRound(h, session, "只聊天", {});
  const later = await userRound(h, session, "再改文件", { "a.txt": "A1" });
  const indexPath = path.join(storeRoot, "s1", "index.json");
  const saved = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.equal(saved.turns[0].userEntryId, later);
  assert.equal(typeof saved.turns[0].endEntryId, "string", "收轮时保存分支末尾，用来判断中途送达");
  delete saved.turns[0].userEntryId;
  delete saved.turns[0].endEntryId;
  fs.writeFileSync(indexPath, JSON.stringify(saved), "utf8");

  const again = createHarness(dir, { session, storeRoot });
  await again.emit("session_start");
  assert.deepEqual((await again.list()).details.ids, [2]);
  const notice = await again.rewind(`message ${earlier}`);
  assert.equal(notice.level, "info");
  assert.equal(read("a.txt"), "A0");
});

withDir("按消息回滚：编号查不到、不是用户消息或之后没有改动时提示且不动文件", async ({ dir, read, write }) => {
  write("a.txt", "A0");
  const session = createSession();
  const h = createHarness(dir, { session, storeRoot: path.join(dir, "store") });
  await h.emit("session_start");
  await userRound(h, session, "改文件", { "a.txt": "A1" });
  const assistant = session.entries.find((entry) => entry.type === "message" && entry.message.role === "assistant").id;

  let notice = await h.rewind("message missing-id");
  assert.equal(notice.level, "warning");
  assert.equal(notice.msg, "未找到该消息");
  notice = await h.rewind(`message ${assistant}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.msg, "未找到该消息");

  const later = await userRound(h, session, "不改文件", {});
  notice = await h.rewind(`message ${later}`);
  assert.equal(notice.level, "warning");
  assert.equal(notice.msg, "该消息之后没有可还原的文件改动");
  assert.equal(read("a.txt"), "A1");
  assert.equal(h.prompts.length, 0);
});

test("路径换算：先认原样的名字，没有再认去掉 @、换成半角空格的", () => {
  const cwd = makeDir();
  const at = (name) => path.join(cwd, name);
  assert.deepEqual(toolPathCandidates("src/a.ts", cwd), [at("src/a.ts")]);
  assert.deepEqual(toolPathCandidates("@a.txt", cwd), [at("@a.txt"), at("a.txt")]);
  assert.equal(resolveToolPath("@a.txt", cwd), at("@a.txt"));
  fs.writeFileSync(at("a.txt"), "");
  assert.equal(resolveToolPath("@a.txt", cwd), at("a.txt"));
  fs.writeFileSync(at("@a.txt"), "");
  assert.equal(resolveToolPath("@a.txt", cwd), at("@a.txt"));
  fs.writeFileSync(at("会议 记录.md"), "");
  assert.equal(resolveToolPath("会议\u3000记录.md", cwd), at("会议 记录.md"));
  fs.writeFileSync(at("会议\u3000记录.md"), "");
  assert.equal(resolveToolPath("会议\u3000记录.md", cwd), at("会议\u3000记录.md"));
  assert.equal(resolveToolPath("@~/x", cwd), at("@~/x"));
  assert.ok(toolPathCandidates("@~/x", cwd).includes(path.join(os.homedir(), "x")));
  fs.rmSync(cwd, { recursive: true, force: true });
});
