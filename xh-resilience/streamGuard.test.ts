// 流式复读熔断、参数膨胀与静默超时看门狗测试。运行：node --test streamGuard.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import {
  detectExactPeriodLoop,
  detectNumberedKeyLoop,
  detectToolArgBloat,
  sanitizeContextMessages,
  SANITIZED_PLACEHOLDER,
} from "./streamGuard.ts";
import { setup, readState, startSession, settle, resumeMessages, pushSuccess, pushUser } from "./testKit.ts";

test("纯检测：递增编号 JSON 键复读（复现 verifyTimeoutSeconds_0..25）命中，正常坐标与代码不误报", () => {
  let degenerate = '{"tasks":[{"id":"p0","verifyTimeoutSeconds_0":1';
  for (let i = 1; i <= 26; i += 1) {
    degenerate += `,"verifyTimeoutSeconds_${i}"`;
  }
  const hit = detectNumberedKeyLoop(degenerate);
  assert.ok(hit !== null && hit.includes("verifyTimeoutSeconds_#"), "应命中递增键复读");

  // 正常坐标列表、数字列表不应误报
  const normalCoords = JSON.stringify({
    vertices: Array.from({ length: 120 }, (_, i) => [i * 0.1, Math.sin(i), Math.cos(i)]),
    faces: Array.from({ length: 60 }, (_, i) => [i, i + 1, i + 2, i + 3]),
  });
  assert.equal(detectNumberedKeyLoop(normalCoords), null);

  // 正常多任务列表（字段名不同，不带递增重复编号）不应误报
  const normalTasks = JSON.stringify({
    tasks: Array.from({ length: 12 }, (_, i) => ({
      id: `t${i}`,
      title: `实现第 ${i} 个组件`,
      status: i === 0 ? "in_progress" : "pending",
      verifyCmd: `python -B test_${i}.py`,
    })),
  });
  assert.equal(detectNumberedKeyLoop(normalTasks), null);
});

test("纯检测：精确周期复读命中，普通空格/横线分隔符不误报", () => {
  const repeated = "前言结束。" + "请检查这个模块的输出并重试，".repeat(16);
  const hit = detectExactPeriodLoop(repeated);
  assert.ok(hit !== null && hit.includes("连续复读片段"));

  const separators = "Header\n" + "-".repeat(600) + "\n" + " ".repeat(600);
  assert.equal(detectExactPeriodLoop(separators), null);
});

test("纯检测：轻量控制工具超过 32KB 参数膨胀命中，write/bash 不受此上限限制", () => {
  assert.ok(detectToolArgBloat("orch_sync_tasks", 33 * 1024) !== null);
  assert.equal(detectToolArgBloat("orch_sync_tasks", 8 * 1024), null);
  assert.equal(detectToolArgBloat("write", 120 * 1024), null);
  assert.equal(detectToolArgBloat("bash", 120 * 1024), null);
});

test("上下文清理：被中止或撞上限的复读 toolCall 参数被替换，不污染下一轮模型输入", () => {
  let huge = '{"tasks":[],';
  for (let i = 0; i < 400; i += 1) huge += `"verifyTimeoutSeconds_${i}":${i},`;
  const messages = [
    { role: "user", content: "同步任务板" },
    {
      role: "assistant",
      stopReason: "length",
      timestamp: 1000,
      content: [
        { type: "text", text: "好的，同步一下" },
        { type: "toolCall", id: "c1", name: "orch_sync_tasks", arguments: huge },
      ],
    },
    { role: "toolResult", toolName: "orch_sync_tasks", content: [{ type: "text", text: "truncated" }] },
  ];
  const cleaned = sanitizeContextMessages(messages);
  assert.ok(cleaned !== null);
  assert.equal(cleaned[1].content[0].text, "好的，同步一下");
  assert.deepEqual(cleaned[1].content[1], { type: "text", text: SANITIZED_PLACEHOLDER });
  // 原数组不被原地修改
  assert.equal(messages[1].content[1].type, "toolCall");
});

test("端到端：流式 toolcall_delta 出现递增复读键 → 立即 abort + 自动清脏 + 自动重试（最多 2 次后暂停）", async () => {
  const { clock, fake, ctx, root } = setup();
  let aborted = 0;
  (ctx as any).abort = () => {
    aborted += 1;
  };
  await startSession(fake, ctx);

  async function triggerOneLoop(ts: number) {
    await fake.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: ts }, ctx);
    const partial = {
      role: "assistant",
      timestamp: ts,
      content: [{ type: "toolCall", id: "tc-1", name: "orch_sync_tasks", arguments: {} }],
    };
    await fake.emit("message_start", { type: "message_start", message: partial }, ctx);
    await fake.emit(
      "message_update",
      { type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial } },
      ctx,
    );
    let chunk = '{"tasks":[';
    for (let i = 0; i < 30; i += 1) chunk += `"verifyTimeoutSeconds_${i}",`;
    await fake.emit(
      "message_update",
      { type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: chunk, partial } },
      ctx,
    );
    await fake.emit("message_end", { type: "message_end", message: { ...partial, stopReason: "aborted" } }, ctx);
    await settle(fake, ctx, { aborted: true });
  }

  // 第 1 次复读熔断：立即 abort，2 秒后发出纠偏续跑，且不锁死 arbiter
  await triggerOneLoop(clock.nowMs);
  assert.equal(aborted, 1);
  assert.equal(readState(root).paused, null, "内部熔断不应被误判为用户主动停止");
  clock.advance(2_000);
  assert.equal(resumeMessages(fake).length, 1);
  assert.match(resumeMessages(fake)[0].message.content, /异常复读\/参数膨胀熔断/);
  assert.match(resumeMessages(fake)[0].message.content, /第 1\/2 次/);

  // context 钩子应清洗那条被中止的脏消息
  const hugeArgs = '{"tasks":[],' + Array.from({ length: 1200 }, (_, i) => `"verifyTimeoutSeconds_${i}":1`).join(",") + "}";
  const ctxRes = await fake.emit(
    "context",
    {
      type: "context",
      messages: [
        { role: "user", content: "继续" },
        {
          role: "assistant",
          stopReason: "aborted",
          timestamp: clock.nowMs - 2_000,
          content: [{ type: "toolCall", id: "tc-1", name: "orch_sync_tasks", arguments: hugeArgs }],
        },
      ],
    },
    ctx,
  );
  assert.ok(ctxRes && Array.isArray(ctxRes.messages));
  assert.deepEqual(ctxRes.messages[1].content[0], { type: "text", text: SANITIZED_PLACEHOLDER });

  // 第 2 次复读熔断：再重试 1 次（第 2/2 次）
  await triggerOneLoop(clock.nowMs);
  assert.equal(aborted, 2);
  clock.advance(2_000);
  assert.equal(resumeMessages(fake).length, 2);
  assert.match(resumeMessages(fake)[1].message.content, /第 2\/2 次/);

  // 第 3 次连续复读熔断：不再重试，发告警提醒用户
  await triggerOneLoop(clock.nowMs);
  assert.equal(aborted, 3);
  clock.advance(10_000);
  assert.equal(resumeMessages(fake).length, 2, "超过 2 次后停止自动重试");
  const openAlerts = readState(root).alerts.filter((a: any) => !a.resolved);
  assert.equal(openAlerts.length, 1);
  assert.match(openAlerts[0].text, /复读熔断/);
});

test("端到端：流静默超时自动断流重试；执行工具期间暂停流超时不误杀；用户手动停止不续跑", async () => {
  const { clock, fake, ctx, root, branch } = setup({
    env: { XH_STREAM_FIRST_BYTE_SEC: "60", XH_STREAM_IDLE_SEC: "30" },
  });
  let aborted = 0;
  (ctx as any).abort = () => {
    aborted += 1;
  };
  await startSession(fake, ctx);

  // 1) 工具执行期间：即使 5 分钟没有 message_update 也绝不触发流超时
  await fake.emit("turn_start", { type: "turn_start", turnIndex: 0, timestamp: clock.nowMs }, ctx);
  await fake.emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} }, ctx);
  clock.advance(300_000);
  assert.equal(aborted, 0, "工具执行中不可触发流超时");
  await fake.emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: {}, isError: false }, ctx);
  await fake.emit("message_end", { type: "message_end", message: { role: "assistant", stopReason: "stop" } }, ctx);
  pushSuccess(branch, clock.nowMs);
  await settle(fake, ctx);

  // 2) 流中静默 30 秒无新分片：触发 abort 并在 5 秒后自动重试
  await fake.emit("turn_start", { type: "turn_start", turnIndex: 1, timestamp: clock.nowMs }, ctx);
  const partial = { role: "assistant", timestamp: clock.nowMs, content: [{ type: "text", text: "开始..." }] };
  await fake.emit("message_start", { type: "message_start", message: partial }, ctx);
  await fake.emit(
    "message_update",
    { type: "message_update", message: partial, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "开始...", partial } },
    ctx,
  );
  clock.advance(29_000);
  assert.equal(aborted, 0);
  clock.advance(1_000);
  assert.equal(aborted, 1, "满 30 秒静默触发断流");
  await settle(fake, ctx, { aborted: true });
  clock.advance(5_000);
  assert.equal(resumeMessages(fake).length, 1);
  assert.match(resumeMessages(fake)[0].message.content, /流式输出连续 30 秒无新内容/);

  // 3) 用户手动停止（没有 streamGuard trip）：绝不续跑
  pushUser(branch, "再试一次", clock.nowMs);
  await fake.emit("input", { type: "input", text: "再试一次", source: "interactive" }, ctx);
  await fake.emit("turn_start", { type: "turn_start", turnIndex: 2, timestamp: clock.nowMs }, ctx);
  await settle(fake, ctx, { aborted: true });
  clock.advance(60_000);
  assert.equal(aborted, 1, "用户手动停止后看门狗已清零，不会再触发");
  assert.equal(resumeMessages(fake).length, 1, "用户手动停止不得自动续跑");
});
