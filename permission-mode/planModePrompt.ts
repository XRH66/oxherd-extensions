// extensions/permission-mode/planModePrompt.ts
// Pure helpers for Plan Mode guidance and the submit_plan confirmation body.
// No runtime imports: Node's test runner loads this file without node_modules.

const CJK_OR_FULLWIDTH = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

/** Shared token estimate: CJK/fullwidth characters count 1, everything else 1/3.8. */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_OR_FULLWIDTH.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 3.8);
}

// Injected only in readonly mode. Read-only tools are named so the model can inspect the codebase;
// mutating tools stay listed to keep the prompt prefix cache stable, so these rules override them.
export const PLAN_MODE_SECTION: string = [
  "## Plan Mode (`readonly`)",
  "",
  "You are in read-only Plan Mode (`readonly`). Stay in Plan Mode until the user approves your plan via `submit_plan` or switches the permission mode. Imperative requests (\"fix X\", \"implement Y\") mean plan the change, not execute it. Conversational agreement or answers to `ask_user` do not exit Plan Mode; fold decisions into the plan and submit it via `submit_plan`.",
  "",
  "Ground the plan in the actual codebase using read-only tools (`read`, `find_files`, `grep`). Mutating tools (`edit`, `write`, `bash`, `powershell`, `bg_run`) stay listed in the tool catalog solely to keep the prompt prefix cache stable; these Plan Mode rules override them, so do not call them. Do not call `orch_sync_tasks` during planning; it tracks execution after approval.",
  "",
  "Resolve discoverable codebase facts yourself. Use `ask_user` only for genuine user-owned choices or material ambiguity that code inspection cannot settle. Never use `ask_user` to ask \"should I proceed?\" or \"is my plan ready?\", because the user sees and approves the plan through `submit_plan`.",
  "",
  "Keep the plan concise yet decision-complete, with no open design choices, in five parts:",
  "- Context: why this change is needed, the problem and root cause, and the intended outcome.",
  "- Single recommended approach: commit to your best recommendation (do not dump a menu of unchosen alternatives), with ordered execution steps.",
  "- Affected files and boundaries: critical files to modify (for repeated patterns across many files, summarize with representative paths), plus public API, data-flow, edge-case, and failure-mode impacts.",
  "- Reused utilities: existing functions, types, or helpers found in the repo to reuse instead of building duplicates, with file paths.",
  "- Verification: concrete end-to-end commands, tests, or checks that prove the change works.",
  "",
  "When ready, make `submit_plan` the only and final tool call of that assistant turn. Do not paste the full plan again in prose before or after calling `submit_plan`. If the user declines approval, incorporate their feedback and resubmit via `submit_plan`.",
].join("\n");

/** Keep sections.plan_mode in sync with the session mode; other modes carry no plan-mode tokens. */
export function applyPlanModePrompt(
  systemPromptOptions: { sections?: Record<string, string> } | undefined,
  mode: "readonly" | "confirm" | "full",
): void {
  if (!systemPromptOptions) return;
  if (mode === "readonly") {
    if (!systemPromptOptions.sections) systemPromptOptions.sections = {};
    systemPromptOptions.sections.plan_mode = PLAN_MODE_SECTION;
    return;
  }
  if (systemPromptOptions.sections) delete systemPromptOptions.sections.plan_mode;
}

export interface PlanSubmissionInput {
  title: string;
  summary: string;
  steps: string[];
  context?: string;
  affectedFiles?: string[];
  reusedUtilities?: string[];
  verification?: string;
  requestedMode?: "confirm" | "full";
}

/** Formal Chinese confirmation body; optional fields append only when present so legacy plans read unchanged. */
export function formatPlanApprovalBody(
  params: PlanSubmissionInput,
  targetModeLabel: string,
  targetMode: "confirm" | "full",
): string {
  let body = `${params.summary.trim()}`;
  if (params.context?.trim()) {
    body += `\n\n背景与原因：\n${params.context.trim()}`;
  }
  body += `\n\n执行步骤：\n${params.steps.map((s, idx) => `${idx + 1}. ${s}`).join("\n")}`;
  if (params.affectedFiles && params.affectedFiles.length > 0) {
    body += `\n\n预计涉及文件：\n${params.affectedFiles.map((f) => `- ${f}`).join("\n")}`;
  }
  if (params.reusedUtilities && params.reusedUtilities.length > 0) {
    body += `\n\n复用既有模块与函数：\n${params.reusedUtilities.map((u) => `- ${u}`).join("\n")}`;
  }
  if (params.verification?.trim()) {
    body += `\n\n验证方式：\n${params.verification.trim()}`;
  }
  body += `\n\n批准后，授权模式将切换为“${targetModeLabel} (${targetMode})”并开始执行。`;
  return body;
}
