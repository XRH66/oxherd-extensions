// 上下文用到多少压缩、多少算大。运行：node --test contextBudget.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, writeValues } from "./testKit.mjs";

const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { compactionPoint, contextBudget } = await import("./contextBudget.ts");
const model = (contextWindow, extra = {}) => ({ provider: "p", id: "m", contextWindow, ...extra });

test("用到上限的九成就压缩，窗口比上限小时按窗口算", () => {
  assert.deepEqual([1_000_000, 400_000, 272_000, 128_000, 8_000].map((window) => compactionPoint("400000", window)), [360_000, 360_000, 244_800, 111_616, 6_000]);
  assert.deepEqual([1_000_000, 4_194_304].map((window) => compactionPoint("max", window)), [900_000, 3_774_873]);
});

test("每个模型都按上限压缩，不用单独配；换上限立刻生效，打开第二个会话也不会套两层", () => {
  const settings = new SettingsManager();
  const at = (picked) => picked.contextWindow - settings.getCompactionSettings(picked).reserveTokens;
  const h = createHarness();
  assert.equal(at(model(1_000_000)), 360_000);
  writeValues(h.root, { contextLimit: "max" });
  assert.equal(at(model(1_000_000)), 900_000);
  createHarness({ values: { contextLimit: "400000" } });
  assert.equal(at(model(1_000_000)), 360_000);
  assert.deepEqual(settings.getCompactionSettings(model(1_000_000)), { enabled: true, reserveTokens: 640_000, keepRecentTokens: 20_000 }, "其余设置照旧");
});

test("不知道窗口、或是虚拟模型时，用 Pi 自己的", () => {
  createHarness();
  for (const picked of [undefined, model(0), model(1_000_000, { api: "pi-virtual" })]) assert.equal(new SettingsManager().getCompactionSettings(picked).reserveTokens, 16_384);
});

test("上下文提醒跟着压缩位置走，不是固定数字", () => {
  const hint = (contextWindow) => contextBudget({ getContextUsage: () => ({ tokens: 1, contextWindow }) }, "400000");
  assert.deepEqual(hint(200_000), { compactAt: 180_000, firstHint: 108_000, repeatEvery: 27_000 });
  assert.equal(hint(1_000_000).firstHint, 200_000, "窗口再大也不拖到几十万才说");
});
