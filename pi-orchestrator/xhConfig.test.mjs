// 本扩展自己的设置项。怎么读、怎么校验是共用的那份，在 xh-resilience 里测。运行：node --test xhConfig.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, open, readSchema, writeValues } from "./testKit.mjs";

test("加载时写出设置说明；默认值、范围和可选项都在里面", () => {
  const schema = readSchema(createHarness().root);
  assert.equal(schema.extension, "pi-orchestrator");
  assert.deepEqual(
    schema.items.map((item) => [item.key, item.default]),
    [
      ["preference", "balanced"],
      ["strongModel", ""],
      ["maxSettleRetries", 3],
      ["repeatCallLimit", 3],
      ["contextLimit", "400000"],
      ["promptProfile", "standard"],
      ["compactionStyle", "structured"],
    ],
  );
  assert.deepEqual(schema.items.slice(2, 4).map((item) => [item.min, item.max]), [[1, 20], [0, 10]]);
  assert.deepEqual(schema.items[0].options.map((option) => option.label), ["节省", "均衡", "快速"]);
  assert.equal(schema.items[1].options[0].label, "不更换");
  assert.deepEqual(schema.items[5].options.map((option) => option.label), ["标准", "精简"]);
  assert.deepEqual(schema.items[6].options.map((option) => option.label), ["结构化九段", "Pi 默认"]);
  for (const item of schema.items) {
    assert.ok(item.label && item.help, item.key);
    assert.deepEqual(schema.effective[item.key], { value: item.default, source: "default" });
  }
});

test("新增枚举设置项支持环境变量与无效值回退，并在接线处按开关生效", async () => {
  const fromEnv = readSchema(
    createHarness({
      env: {
        XH_ORCH_PROMPT_PROFILE: "minimal",
        XH_ORCH_COMPACTION_STYLE: "pi",
      },
    }).root,
  );
  assert.equal(fromEnv.effective.promptProfile.value, "minimal");
  assert.equal(fromEnv.effective.compactionStyle.value, "pi");

  const badValues = readSchema(
    createHarness({
      values: { promptProfile: "loud", compactionStyle: "magic" },
    }).root,
  );
  assert.equal(badValues.effective.promptProfile.value, "standard");
  assert.equal(badValues.effective.compactionStyle.value, "structured");

  // promptProfile 热切换：standard 注入 engineering_discipline，切 minimal 后下一轮移除
  const h = createHarness();
  await h.start();
  const promptOpts = { selectedTools: ["read", "powershell", "find_files"], hiddenTools: [], sections: {}, toolGuidelines: {} };
  await h.emit("before_agent_start", { messageType: "user", message: { content: "go" }, systemPromptOptions: promptOpts });
  assert.ok(promptOpts.sections.engineering_discipline);
  assert.ok(promptOpts.toolGuidelines.powershell?.length > 0);
  writeValues(h.root, { promptProfile: "minimal" });
  await h.emit("before_agent_start", { messageType: "user", message: { content: "go" }, systemPromptOptions: promptOpts });
  assert.equal("engineering_discipline" in promptOpts.sections, false);
});

test("收尾检查的次数：用户没设时用环境变量，越界的不用", async () => {
  for (const [values, env, limit] of [[{}, { XH_ORCH_MAX_SETTLE_RETRIES: "4" }, 4], [{ maxSettleRetries: 20 }, {}, 20], [{ maxSettleRetries: 21 }, {}, 3], [{ maxSettleRetries: "3 次" }, {}, 3]]) {
    const h = createHarness({ values, env });
    await h.user();
    await h.sync([open("a")]);
    assert.ok((await h.gate()).startsWith(`[SETTLE_GATE 1/${limit}]`), JSON.stringify([values, env]));
  }
});

test("轮中改设置不影响这一轮，下一轮开始时生效", async () => {
  const h = createHarness();
  const limit = async () => {
    await h.sync([open("a")]);
    return (await h.gate()).slice(0, 17);
  };
  await h.user();
  writeValues(h.root, { maxSettleRetries: 2 });
  assert.equal(await limit(), "[SETTLE_GATE 1/3]");
  await h.user();
  assert.equal(await limit(), "[SETTLE_GATE 1/2]");
  writeValues(h.root, { maxSettleRetries: 5 });
  await h.settled();
  assert.equal(readSchema(h.root).effective.maxSettleRetries.value, 5, "一轮结束时也会看一眼");
});
