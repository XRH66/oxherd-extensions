// extensions/pi-orchestrator/xhConfig.ts
// 本扩展的设置项。读取、校验、写 schema 都在共用的 extensionSettings.ts。

import type { ContextLimit } from "./contextBudget.ts";
import type { SettingOption, SettingsDefinition } from "./extensionSettings.ts";
import type { PromptProfile } from "./promptGuidance.ts";

export type Preference = "economy" | "balanced" | "fast";
export type CompactionStyle = "structured" | "pi";

export interface OrchestratorValues {
  preference: Preference;
  strongModel: string;
  maxSettleRetries: number;
  repeatCallLimit: number;
  contextLimit: ContextLimit;
  promptProfile: PromptProfile;
  compactionStyle: CompactionStyle;
}

export const NO_SWITCH_OPTION: SettingOption = { value: "", label: "不更换" };

/** “难题换用的模型”的可选项跟着当前可用的模型变，所以每次现拼。 */
export function orchestratorSettings(modelOptions: SettingOption[]): SettingsDefinition {
  return {
    extension: "pi-orchestrator",
    title: "任务编排与收尾检查",
    description: "设置任务清单的并行数量、失败处理方式，以及收尾时的完成检查。",
    items: [
      {
        key: "preference",
        label: "调度偏好",
        help: "决定同时进行的任务数量，以及更换为更强模型的时机。",
        type: "enum",
        options: [
          { value: "economy", label: "节省" },
          { value: "balanced", label: "均衡" },
          { value: "fast", label: "快速" },
        ],
        default: "balanced",
        applies: "next_turn",
        env: "XH_ORCH_PREFERENCE",
      },
      {
        key: "strongModel",
        label: "疑难任务的备用模型",
        help: "同一任务反复失败时临时更换，完成后恢复。“均衡”在第 2 次失败后更换，“快速”在第 1 次失败后更换，“节省”不更换。",
        type: "model",
        options: modelOptions,
        default: "",
        applies: "next_turn",
        env: "XH_ORCH_STRONG_MODEL",
      },
      {
        key: "maxSettleRetries",
        label: "收尾检查重试上限（次）",
        help: "存在未完成的任务或检查未通过时自动继续。连续达到该次数仍无进展则暂停，有进展时重新计数，累计最多为该值的 5 倍。",
        type: "number",
        default: 3,
        min: 1,
        max: 20,
        step: 1,
        applies: "next_turn",
        env: "XH_ORCH_MAX_SETTLE_RETRIES",
      },
      {
        key: "repeatCallLimit",
        label: "重复调用拦截阈值（次）",
        help: "同一轮中，同一工具以相同参数调用且结果无变化时，第 N 次调用将被拦截并提示更换做法。默认 3，可填 0（关闭）或 2–10，填 1 时按 2 处理。",
        type: "number",
        default: 3,
        min: 0,
        max: 10,
        step: 1,
        applies: "next_turn",
        env: "XH_ORCH_REPEAT_CALL_LIMIT",
        normalize: (value) => (Math.floor(Number(value)) === 1 ? 2 : Math.floor(Number(value))),
      },
      {
        key: "contextLimit",
        label: "上下文上限",
        help: "用到上限的九成时，自动压缩较早的对话。模型窗口小于上限时，按模型窗口计算。对话底栏的上下文菜单修改的是同一项。",
        type: "enum",
        options: [
          { value: "400000", label: "400K" },
          { value: "max", label: "模型上限" },
        ],
        default: "400000",
        applies: "next_turn",
        env: "XH_ORCH_CONTEXT_LIMIT",
      },
      {
        key: "promptProfile",
        label: "工程行为与工具引导",
        help: "在系统提示词中按当前启用的工具注入精炼的工程纪律、PowerShell 与 Git 防错规范及子智能体交接要求；选“精简”则不注入。",
        type: "enum",
        options: [
          { value: "standard", label: "标准" },
          { value: "minimal", label: "精简" },
        ],
        default: "standard",
        applies: "next_turn",
        env: "XH_ORCH_PROMPT_PROFILE",
      },
      {
        key: "compactionStyle",
        label: "上下文压缩摘要",
        help: "自动或手动压缩时生成九段式结构化摘要并自动剥离复盘草稿，保留关键代码片段、报错与修法；选“Pi 默认”则使用内核自带摘要。",
        type: "enum",
        options: [
          { value: "structured", label: "结构化九段" },
          { value: "pi", label: "Pi 默认" },
        ],
        default: "structured",
        applies: "next_turn",
        env: "XH_ORCH_COMPACTION_STYLE",
      },
    ],
  };
}
