// promptGuidance.ts 的硬性 token 预算、配置分支、隐藏工具过滤、幂等性与内容边界。
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALL_SUPPORTED_GUIDELINE_TOOLS,
  ENGINEERING_DISCIPLINE_MAIN,
  ENGINEERING_DISCIPLINE_SUBAGENT,
  applyPromptGuidance,
  buildToolGuidelinesForDeclared,
  estimateTokens,
} from "./promptGuidance.ts";

const guidelineTokens = (guidelines) => Object.values(guidelines).flat().reduce((sum, line) => sum + estimateTokens(line), 0);

test("硬性 token 预算：主会话 ≤ 750，子智能体 ≤ 450，全部工具规则 ≤ 850", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abc"), 1);
  assert.equal(estimateTokens("中文"), 2);
  const mainTokens = estimateTokens(ENGINEERING_DISCIPLINE_MAIN);
  const subagentTokens = estimateTokens(ENGINEERING_DISCIPLINE_SUBAGENT);
  const all = buildToolGuidelinesForDeclared(new Set(ALL_SUPPORTED_GUIDELINE_TOOLS));
  const worstCase = buildToolGuidelinesForDeclared(new Set([...ALL_SUPPORTED_GUIDELINE_TOOLS, "find_files", "grep"]));
  const toolTokens = guidelineTokens(all);
  const worstTokens = guidelineTokens(worstCase);
  assert.ok(mainTokens <= 750, `engineering_discipline main ${mainTokens} > 750`);
  assert.ok(subagentTokens <= 450, `engineering_discipline subagent ${subagentTokens} > 450`);
  assert.ok(toolTokens <= 850, `tool guidelines ${toolTokens} > 850`);
  assert.ok(worstTokens <= 850, `tool guidelines worst-case (with find_files & grep) ${worstTokens} > 850`);
});

test('profile "minimal"：不加任何引导，并移除已有的 engineering_discipline', () => {
  const options = {
    selectedTools: [...ALL_SUPPORTED_GUIDELINE_TOOLS, "find_files", "grep"],
    hiddenTools: [],
    sections: { engineering_discipline: "stale text", keep_me: "untouched" },
    toolGuidelines: { read: ["existing Pi read line"] },
  };
  applyPromptGuidance(options, { profile: "minimal" });
  assert.equal("engineering_discipline" in options.sections, false);
  assert.equal(options.sections.keep_me, "untouched");
  assert.deepEqual(options.toolGuidelines, { read: ["existing Pi read line"] });

  const bare = { selectedTools: ["read", "edit", "write", "bash", "powershell"] };
  applyPromptGuidance(bare, { profile: "minimal" });
  assert.deepEqual(bare, { selectedTools: ["read", "edit", "write", "bash", "powershell"] });
  assert.doesNotThrow(() => applyPromptGuidance(undefined, { profile: "standard" }));
  assert.doesNotThrow(() => applyPromptGuidance(undefined, { profile: "minimal" }));
});

test("isSubagent：注入精简子智能体纪律，省略探索式问答", () => {
  const sub = { selectedTools: ["read"], sections: {} };
  applyPromptGuidance(sub, { profile: "standard", isSubagent: true });
  assert.equal(sub.sections.engineering_discipline, ENGINEERING_DISCIPLINE_SUBAGENT);
  assert.ok(estimateTokens(ENGINEERING_DISCIPLINE_SUBAGENT) < estimateTokens(ENGINEERING_DISCIPLINE_MAIN));
  assert.match(ENGINEERING_DISCIPLINE_MAIN, /exploratory/i);
  assert.doesNotMatch(ENGINEERING_DISCIPLINE_SUBAGENT, /exploratory|assumptions/i);

  const main = { selectedTools: ["read"], sections: {} };
  applyPromptGuidance(main, { profile: "standard" });
  assert.equal(main.sections.engineering_discipline, ENGINEERING_DISCIPLINE_MAIN);
  const falseSubagent = { selectedTools: [], sections: {} };
  applyPromptGuidance(falseSubagent, { profile: "standard", isSubagent: false });
  assert.equal(falseSubagent.sections.engineering_discipline, ENGINEERING_DISCIPLINE_MAIN);
});

test("declaredTools 过滤、hiddenTools 与单份 Git 安全规则", () => {
  // codemode: only 会藏掉 powershell、subagent、find_files、grep
  const options = {
    selectedTools: [...ALL_SUPPORTED_GUIDELINE_TOOLS, "find_files", "grep"],
    hiddenTools: ["powershell", "subagent", "find_files", "grep"],
    toolGuidelines: {},
    sections: {},
  };
  applyPromptGuidance(options, { profile: "standard" });
  assert.equal("powershell" in options.toolGuidelines, false);
  assert.equal("subagent" in options.toolGuidelines, false);
  assert.equal("find_files" in options.toolGuidelines, false);
  assert.equal("grep" in options.toolGuidelines, false);
  assert.equal(
    options.toolGuidelines.bash.some((line) => line.includes("find_files") || line.includes("grep")),
    false,
    "搜索工具被隐藏后，bash 不应再推荐它们",
  );
  assert.equal(options.toolGuidelines.bash.filter((line) => line.startsWith("Git safety")).length, 1);
  assert.equal(options.toolGuidelines.spawn_subsession.length, 1);
  assert.match(options.toolGuidelines.spawn_subsession[0], /Never delegate understanding/);

  // bash 与 powershell 同时声明：Git 规则只出现一次，挂在 powershell
  const both = buildToolGuidelinesForDeclared(new Set(["bash", "powershell", "find_files", "grep", "subagent", "spawn_subsession"]));
  const gitHosts = Object.entries(both).flatMap(([tool, lines]) => lines.filter((line) => line.startsWith("Git safety")).map(() => tool));
  assert.deepEqual(gitHosts, ["powershell"]);
  assert.equal(both.bash.some((line) => line.startsWith("Git safety")), false);
  assert.ok(both.bash.some((line) => line.includes("find_files")));
  assert.ok(both.powershell.some((line) => line.includes("Select-String")));
  assert.equal(both.subagent.length, 1);
  assert.match(both.subagent[0], /Never delegate understanding/);
  assert.equal(both.spawn_subsession.length, 1);
  assert.notEqual(both.spawn_subsession[0], both.subagent[0], "两者都声明时 spawn_subsession 只留一行交叉引用");
  assert.match(both.spawn_subsession[0], /subagent/);

  // 只有 bash：Git 规则挂在 bash，且没有搜索工具偏好规则
  const onlyBash = buildToolGuidelinesForDeclared(new Set(["bash"]));
  assert.deepEqual(Object.keys(onlyBash), ["bash"]);
  assert.equal(onlyBash.bash.filter((line) => line.startsWith("Git safety")).length, 1);
  assert.equal(onlyBash.bash.some((line) => line.includes("find_files")), false);

  // 只声明 grep 也足以触发搜索工具偏好规则
  const grepOnly = buildToolGuidelinesForDeclared(new Set(["bash", "grep"]));
  assert.ok(grepOnly.bash.some((line) => line.includes("find_files")));

  // 只声明 spawn_subsession：挂完整委派规则
  const spawnOnly = buildToolGuidelinesForDeclared(new Set(["spawn_subsession"]));
  assert.deepEqual(Object.keys(spawnOnly), ["spawn_subsession"]);
  assert.equal(spawnOnly.spawn_subsession[0], both.subagent[0]);
});

test("幂等：重复应用不重复追加，并保留 read/edit 上原有的 Pi 规则", () => {
  const options = {
    selectedTools: [...ALL_SUPPORTED_GUIDELINE_TOOLS, "find_files", "grep"],
    hiddenTools: [],
    sections: { existing_section: "kept" },
    toolGuidelines: { read: ["Pi native read rule"], edit: ["Pi native edit rule", "Another existing edit rule"] },
  };
  applyPromptGuidance(options, { profile: "standard" });
  const afterFirst = structuredClone(options);
  assert.equal(options.toolGuidelines.read[0], "Pi native read rule");
  assert.equal(options.toolGuidelines.read.length, 2);
  assert.deepEqual(options.toolGuidelines.edit.slice(0, 2), ["Pi native edit rule", "Another existing edit rule"]);
  assert.equal(options.toolGuidelines.edit.length, 3);
  assert.equal(options.sections.existing_section, "kept");

  applyPromptGuidance(options, { profile: "standard" });
  assert.deepEqual(options, afterFirst);
  for (const [tool, lines] of Object.entries(options.toolGuidelines)) {
    assert.equal(new Set(lines).size, lines.length, `${tool} 出现重复规则`);
  }
});

test("内容边界：不提及不存在的工具，也不要求先建分支", () => {
  const all = buildToolGuidelinesForDeclared(new Set(ALL_SUPPORTED_GUIDELINE_TOOLS));
  const text = [ENGINEERING_DISCIPLINE_MAIN, ENGINEERING_DISCIPLINE_SUBAGENT, ...Object.values(all).flat()].join("\n");
  for (const forbidden of ["read_image", "todo_write", "subagent_fork", "branch first"]) {
    assert.equal(text.toLowerCase().includes(forbidden), false, `unexpected mention of ${forbidden}`);
  }
  // 关键的蒸馏约束仍在
  assert.match(ENGINEERING_DISCIPLINE_MAIN, /three clear lines beat a premature helper/);
  assert.match(ENGINEERING_DISCIPLINE_MAIN, /first sentence/);
  assert.match(ENGINEERING_DISCIPLINE_MAIN, /never forward credentials/);
  assert.match(text, /--no-verify/);
  assert.match(text, /--amend/);
  assert.match(all.subagent[0], /Never delegate understanding/);
  assert.match(all.orch_sync_tasks[0], /verified completion/);
});
