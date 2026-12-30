// extensions/permission-mode/planMode.test.mjs
// 只读规划模式的提示词注入、模式同步与 submit_plan 向后兼容。Run: node --test extensions/permission-mode/planMode.test.mjs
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
const { estimateTokens, PLAN_MODE_SECTION, applyPlanModePrompt, formatPlanApprovalBody } = await import("./planModePrompt.ts");

function setup(answers = [], entries = []) {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const pi = {
    on(name, fn) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    events: { emit() {} },
    registerCommand(name, spec) { commands.set(name, spec); },
    registerTool(spec) { tools.set(spec.name, spec); },
    appendEntry(customType, data) { entries.push({ type: "custom", customType, data }); },
    getAllTools: () => [],
  };
  permissionModeExtension(pi);
  const prompts = [];
  const ctx = {
    hasUI: true,
    ui: { confirm: async (title, body) => { prompts.push({ title, body }); return answers.shift() ?? false; }, notify() {}, setStatus() {} },
    sessionManager: { getEntries: () => entries, getSessionId: () => "s1" },
  };
  const emit = async (name, event) => {
    let out;
    for (const fn of handlers.get(name) ?? []) out = await fn(event, ctx);
    return out;
  };
  return { commands, tools, prompts, emit, entries, ctx };
}

test("estimateTokens 按共享公式计算", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abc"), 1);
  assert.equal(estimateTokens("abcd"), 2);
  assert.equal(estimateTokens("abcdefghij"), 3);
  assert.equal(estimateTokens("你好"), 2);
  assert.equal(estimateTokens("a你"), 2);
  assert.equal(estimateTokens("ab，"), 2);
});

test("PLAN_MODE_SECTION 不超过 580 token 且覆盖五段式规划规则", () => {
  const tokens = estimateTokens(PLAN_MODE_SECTION);
  assert.ok(tokens <= 580, `PLAN_MODE_SECTION 为 ${tokens} token，超过 580 上限`);
  for (const needle of [
    "submit_plan",
    "ask_user",
    "orch_sync_tasks",
    "Context",
    "Single recommended approach",
    "Affected files and boundaries",
    "Reused utilities",
    "Verification",
    "readonly",
    "read",
    "find_files",
    "grep",
    "edit",
    "write",
    "bash",
    "powershell",
    "bg_run",
    "only and final tool call",
  ]) {
    assert.ok(PLAN_MODE_SECTION.includes(needle), `PLAN_MODE_SECTION 缺少 ${needle}`);
  }
  assert.match(PLAN_MODE_SECTION, /prompt prefix cache stable/i);
});

test("默认 full 模式不注入 plan_mode；/plan 与 /perm readonly 注入；重复调用幂等", async () => {
  const s = setup();
  const options = { sections: { base: "keep me" } };
  assert.equal(await s.emit("before_agent_start", { systemPromptOptions: options }), undefined);
  assert.deepEqual(options.sections, { base: "keep me" });
  assert.equal("plan_mode" in options.sections, false);

  await s.commands.get("plan").handler("", s.ctx);
  assert.equal(await s.emit("before_agent_start", { systemPromptOptions: options }), undefined);
  assert.equal(options.sections.plan_mode, PLAN_MODE_SECTION);
  assert.equal(options.sections.base, "keep me");

  applyPlanModePrompt(options, "readonly");
  const snapshot = { ...options.sections };
  applyPlanModePrompt(options, "readonly");
  assert.deepEqual(options.sections, snapshot);
  assert.equal(Object.keys(options.sections).length, 2);

  const s2 = setup();
  await s2.commands.get("perm").handler("readonly", s2.ctx);
  const fresh = {};
  assert.equal(await s2.emit("before_agent_start", { systemPromptOptions: fresh }), undefined);
  assert.equal(fresh.sections.plan_mode, PLAN_MODE_SECTION);

  // 没有 systemPromptOptions 时只同步模式，不抛错。
  assert.equal(await s2.emit("before_agent_start", {}), undefined);
});

test("applyPlanModePrompt 只增删 plan_mode，保留其他段", () => {
  assert.doesNotThrow(() => applyPlanModePrompt(undefined, "readonly"));
  const options = { sections: { existing: "keep", plan_mode: "stale" } };
  applyPlanModePrompt(options, "confirm");
  assert.deepEqual(options.sections, { existing: "keep" });
  applyPlanModePrompt(options, "readonly");
  applyPlanModePrompt(options, "readonly");
  assert.deepEqual(options.sections, { existing: "keep", plan_mode: PLAN_MODE_SECTION });
  applyPlanModePrompt(options, "full");
  assert.deepEqual(options.sections, { existing: "keep" });

  const noSections = {};
  applyPlanModePrompt(noSections, "readonly");
  assert.equal(noSections.sections.plan_mode, PLAN_MODE_SECTION);
  applyPlanModePrompt(noSections, "confirm");
  assert.equal("plan_mode" in noSections.sections, false);
  assert.deepEqual(noSections.sections, {});
});

test("submit_plan 保留旧字段并新增可选规划字段", () => {
  const schema = setup().tools.get("submit_plan").parameters;
  assert.equal(schema.kind, "object");
  for (const key of [
    "title",
    "summary",
    "steps",
    "affectedFiles",
    "requestedMode",
    "context",
    "reusedUtilities",
    "verification",
  ]) {
    assert.ok(key in schema.properties, `schema 缺少 ${key}`);
  }
  assert.equal(schema.properties.title.kind, "string");
  assert.equal(schema.properties.summary.kind, "string");
  assert.deepEqual(schema.properties.steps.items, { kind: "string" });
  assert.equal(schema.properties.steps.minItems, 1);
  assert.equal(schema.properties.affectedFiles.kind, "array");
  assert.equal(schema.properties.affectedFiles.optional, true);
  assert.deepEqual(schema.properties.requestedMode.anyOf, [
    { kind: "literal", value: "confirm" },
    { kind: "literal", value: "full" },
  ]);
  assert.equal(schema.properties.requestedMode.optional, true);
  assert.equal(schema.properties.context.kind, "string");
  assert.equal(schema.properties.context.optional, true);
  assert.equal(schema.properties.reusedUtilities.kind, "array");
  assert.deepEqual(schema.properties.reusedUtilities.items, { kind: "string" });
  assert.equal(schema.properties.reusedUtilities.optional, true);
  assert.equal(schema.properties.verification.kind, "string");
  assert.equal(schema.properties.verification.optional, true);
});

test("批准 submit_plan 切换到 confirm 或 full，details 不变，下一轮移除 plan_mode", async () => {
  for (const [requestedMode, expectedMode, expectedLabel] of [
    [undefined, "confirm", "标准确认 (confirm)"],
    ["confirm", "confirm", "标准确认 (confirm)"],
    ["full", "full", "完全访问 (full)"],
  ]) {
    const s = setup([true]);
    await s.commands.get("plan").handler("", s.ctx);
    const options = { sections: {} };
    await s.emit("before_agent_start", { systemPromptOptions: options });
    assert.equal(options.sections.plan_mode, PLAN_MODE_SECTION);

    const params = { title: `计划-${expectedMode}`, summary: "简短目标", steps: ["第一步", "第二步"] };
    if (requestedMode !== undefined) params.requestedMode = requestedMode;
    const result = await s.tools.get("submit_plan").execute("call-1", params, undefined, undefined, s.ctx);

    assert.equal(s.prompts.length, 1);
    assert.equal(s.prompts[0].title, `批准执行计划：${params.title}`);
    assert.ok(s.prompts[0].body.includes(`批准后，授权模式将切换为“${expectedLabel}”并开始执行。`));
    assert.deepEqual(result.details, { approved: true, mode: expectedMode, title: params.title });
    assert.ok(result.content[0].text.includes(`计划「${params.title}」已获用户批准`));
    assert.ok(result.content[0].text.includes(expectedLabel));
    assert.equal(s.entries.at(-1).data.mode, expectedMode);

    assert.equal(await s.emit("before_agent_start", { systemPromptOptions: options }), undefined);
    assert.equal("plan_mode" in options.sections, false);
    assert.deepEqual(options.sections, {});
  }
});

test("submit_plan 兼容旧的 { title, summary, steps } 提交", async () => {
  const s = setup([true]);
  await s.commands.get("plan").handler("", s.ctx);
  const result = await s.tools.get("submit_plan").execute(
    "legacy-1",
    { title: "旧计划", summary: "旧摘要", steps: ["查", "改", "测"] },
    undefined,
    undefined,
    s.ctx,
  );
  assert.equal(s.prompts.length, 1);
  assert.equal(
    s.prompts[0].body,
    "旧摘要\n\n执行步骤：\n1. 查\n2. 改\n3. 测\n\n批准后，授权模式将切换为“标准确认 (confirm)”并开始执行。",
  );
  assert.deepEqual(result.details, { approved: true, mode: "confirm", title: "旧计划" });
});

test("submit_plan 把可选的背景、复用模块与验证方式写入正式中文确认框", async () => {
  const s = setup([true]);
  await s.commands.get("plan").handler("", s.ctx);
  const result = await s.tools.get("submit_plan").execute(
    "rich-1",
    {
      title: "五段式计划",
      summary: "把规划指引注入只读模式。",
      context: "模型此前不知道处于只读模式，先撞到拦截才知道。",
      steps: ["新增 planModePrompt.ts", "在 before_agent_start 中同步模式"],
      affectedFiles: ["extensions/permission-mode/planModePrompt.ts", "extensions/permission-mode/index.ts"],
      reusedUtilities: ["extensions/permission-mode/sessionRecord.ts: lastSessionRecord()"],
      verification: "npm test",
      requestedMode: "confirm",
    },
    undefined,
    undefined,
    s.ctx,
  );
  assert.equal(s.prompts.length, 1);
  const body = s.prompts[0].body;
  for (const expected of [
    "把规划指引注入只读模式。",
    "背景与原因：\n模型此前不知道处于只读模式，先撞到拦截才知道。",
    "执行步骤：\n1. 新增 planModePrompt.ts\n2. 在 before_agent_start 中同步模式",
    "预计涉及文件：\n- extensions/permission-mode/planModePrompt.ts\n- extensions/permission-mode/index.ts",
    "复用既有模块与函数：\n- extensions/permission-mode/sessionRecord.ts: lastSessionRecord()",
    "验证方式：\nnpm test",
    "批准后，授权模式将切换为“标准确认 (confirm)”并开始执行。",
  ]) {
    assert.ok(body.includes(expected), `确认框缺少：${expected}`);
  }
  assert.deepEqual(result.details, { approved: true, mode: "confirm", title: "五段式计划" });
});

test("formatPlanApprovalBody 按顺序渲染各段并省略空白可选字段", () => {
  const legacy = formatPlanApprovalBody(
    { title: "标题不进正文", summary: " 目标摘要 ", steps: ["第一步", "第二步"] },
    "标准确认",
    "confirm",
  );
  assert.equal(
    legacy,
    "目标摘要\n\n执行步骤：\n1. 第一步\n2. 第二步\n\n批准后，授权模式将切换为“标准确认 (confirm)”并开始执行。",
  );

  const rich = formatPlanApprovalBody(
    {
      title: "标题不进正文",
      summary: " 目标摘要 ",
      context: " 背景说明 ",
      steps: ["第一步"],
      affectedFiles: ["a.ts", "b/c.ts"],
      reusedUtilities: ["src/foo.ts: bar()"],
      verification: " npm test ",
    },
    "完全访问",
    "full",
  );
  assert.equal(
    rich,
    [
      "目标摘要",
      "",
      "背景与原因：",
      "背景说明",
      "",
      "执行步骤：",
      "1. 第一步",
      "",
      "预计涉及文件：",
      "- a.ts",
      "- b/c.ts",
      "",
      "复用既有模块与函数：",
      "- src/foo.ts: bar()",
      "",
      "验证方式：",
      "npm test",
      "",
      "批准后，授权模式将切换为“完全访问 (full)”并开始执行。",
    ].join("\n"),
  );

  const sparse = formatPlanApprovalBody(
    { title: "t", summary: "s", steps: ["only"], context: "   ", affectedFiles: [], reusedUtilities: [], verification: " \n " },
    "标准确认",
    "confirm",
  );
  assert.equal(sparse, "s\n\n执行步骤：\n1. only\n\n批准后，授权模式将切换为“标准确认 (confirm)”并开始执行。");
});

test("拒绝 submit_plan 保持 readonly 模式与 plan_mode 段", async () => {
  const s = setup([false]);
  await s.commands.get("plan").handler("", s.ctx);
  const options = { sections: { base: "keep" } };
  await s.emit("before_agent_start", { systemPromptOptions: options });
  assert.equal(options.sections.plan_mode, PLAN_MODE_SECTION);

  const result = await s.tools.get("submit_plan").execute(
    "decline-1",
    { title: "未批准计划", summary: "待调整", steps: ["步骤"] },
    undefined,
    undefined,
    s.ctx,
  );
  assert.equal(s.prompts.length, 1);
  assert.equal(s.prompts[0].title, "批准执行计划：未批准计划");
  assert.ok(result.content[0].text.includes("用户暂未批准该计划"));
  assert.deepEqual(result.details, { approved: false, mode: "readonly" });
  assert.equal(s.entries.length, 1, "拒绝不写入新的模式记录");

  const nextOptions = { sections: {} };
  await s.emit("before_agent_start", { systemPromptOptions: nextOptions });
  assert.equal(nextOptions.sections.plan_mode, PLAN_MODE_SECTION);
  assert.equal(options.sections.plan_mode, PLAN_MODE_SECTION);
});

test("before_agent_start 无需先运行 /plan 就从会话记录同步 readonly", async () => {
  const entries = [{ type: "custom", customType: "xh_permission_mode", data: { mode: "readonly" } }];
  const s = setup([], entries);
  const options = { sections: {} };
  assert.equal(await s.emit("before_agent_start", { systemPromptOptions: options }), undefined);
  assert.equal(options.sections.plan_mode, PLAN_MODE_SECTION);

  // 之后外部写入的记录同样在下一轮生效：切到 confirm 时移除该段。
  entries.push({ type: "custom", customType: "xh_permission_mode", data: { mode: "confirm" } });
  assert.equal(await s.emit("before_agent_start", { systemPromptOptions: options }), undefined);
  assert.equal("plan_mode" in options.sections, false);
});
