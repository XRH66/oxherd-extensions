// Structured 9-section compaction: analysis stripping, serialization, file provenance, and safe fallbacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SUMMARIZATION_SYSTEM_PROMPT,
  buildStructuredCompactionPrompt,
  buildTurnPrefixCompactionPrompt,
  extractAssistantSummary,
  extractSummaryText,
  formatCompactionFiles,
  runStructuredCompaction,
  serializeMessagesForCompaction,
} from "./structuredCompaction.ts";

function makeEvent(preparation = {}, extra = {}) {
  return {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: "entry-42",
      messagesToSummarize: [{ role: "user", content: "Please fix the parser." }],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 12_345,
      previousSummary: undefined,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
      ...preparation,
    },
    branchEntries: [],
    customInstructions: undefined,
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
    ...extra,
  };
}

function makeCtx(overrides = {}) {
  return {
    model: { provider: "test", id: "model-a", reasoning: true },
    thinkingLevel: "high",
    modelRegistry: {
      streamSimple() {
        throw new Error("unexpected streamSimple call");
      },
    },
    ...overrides,
  };
}

test("extractSummaryText strips analysis and unwraps the last non-empty summary", () => {
  const raw =
    "<analysis>thinking... a <summary>WRONG</summary> mention here</analysis>\n\n" +
    "<summary>\n  Real summary\nline two\n</summary>";
  assert.equal(extractSummaryText(raw), "Real summary\nline two");
  assert.equal(extractSummaryText("<summary>first</summary>\n<summary>second</summary>\n<summary>  </summary>"), "second");
  assert.equal(extractSummaryText("<ANALYSIS>uppercase scratch</ANALYSIS><SUMMARY>Upper</SUMMARY>"), "Upper");
  assert.equal(extractSummaryText("<summary>real</summary><analysis>later scratch</analysis>"), "real");
});

test("extractSummaryText never leaks an unclosed analysis block", () => {
  assert.equal(extractSummaryText("<analysis>unclosed scratchpad that must not leak"), null);
  assert.equal(extractSummaryText("<analysis>scratch\n<summary>unterminated"), null);
  assert.equal(extractSummaryText("cleaned prefix\n<analysis>unclosed scratchpad"), "cleaned prefix");
});

test("extractSummaryText falls back to plain text and returns null when nothing remains", () => {
  assert.equal(extractSummaryText("1. Primary Request and Intent: do work"), "1. Primary Request and Intent: do work");
  assert.equal(extractSummaryText("</summary>plain<summary>"), "plain");
  assert.equal(extractSummaryText("<analysis>only scratch</analysis>"), null);
  assert.equal(extractSummaryText("<summary>   </summary>"), null);
  assert.equal(extractSummaryText("   \n\t "), null);
  assert.equal(extractSummaryText(""), null);
});

test("formatCompactionFiles deduplicates, excludes modified files from reads, sorts, and emits XML", () => {
  const result = formatCompactionFiles({
    read: ["src/b.ts", "src/a.ts", "src/b.ts", "src/m1.ts"],
    written: ["src/m3.ts", "src/m1.ts"],
    edited: ["src/m2.ts", "src/m1.ts"],
  });
  assert.deepEqual(result.modifiedFiles, ["src/m1.ts", "src/m2.ts", "src/m3.ts"]);
  assert.deepEqual(result.readFiles, ["src/a.ts", "src/b.ts"]);
  assert.equal(
    result.xmlBlock,
    "\n\n<read-files>\nsrc/a.ts\nsrc/b.ts\n</read-files>\n\n" +
      "<modified-files>\nsrc/m1.ts\nsrc/m2.ts\nsrc/m3.ts\n</modified-files>",
  );
});

test("formatCompactionFiles handles empty and single-sided lists", () => {
  assert.deepEqual(formatCompactionFiles(), { readFiles: [], modifiedFiles: [], xmlBlock: "" });
  assert.deepEqual(formatCompactionFiles({ read: [], written: [], edited: [] }), {
    readFiles: [],
    modifiedFiles: [],
    xmlBlock: "",
  });
  const onlyRead = formatCompactionFiles({ read: new Set(["b", "a"]) });
  assert.deepEqual(onlyRead.readFiles, ["a", "b"]);
  assert.deepEqual(onlyRead.modifiedFiles, []);
  assert.equal(onlyRead.xmlBlock, "\n\n<read-files>\na\nb\n</read-files>");

  const both = formatCompactionFiles({ edited: new Set(["x"]), read: new Set(["x", "y"]) });
  assert.deepEqual(both.readFiles, ["y"]);
  assert.deepEqual(both.modifiedFiles, ["x"]);
  assert.equal(
    both.xmlBlock,
    "\n\n<read-files>\ny\n</read-files>\n\n<modified-files>\nx\n</modified-files>",
  );
});

test("serializeMessagesForCompaction formats roles, omits thinking, and renders tool calls", () => {
  const messages = [
    { role: "user", content: "Fix the parser" },
    {
      role: "user",
      content: [
        { type: "text", text: "See screenshot" },
        { type: "image", data: "xx", mimeType: "image/png" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "SECRET CHAIN OF THOUGHT" },
        { type: "text", text: "I will inspect the file." },
        { type: "toolCall", name: "read", arguments: { path: "src/parser.ts", limit: 20 } },
        { type: "toolCall", name: "grep", arguments: { pattern: "token", flags: ["i", "m"] } },
      ],
    },
    { role: "assistant", content: [{ type: "thinking", thinking: "ONLY THINKING" }] },
    { role: "toolResult", content: [{ type: "text", text: "file contents" }] },
    { role: "bashExecution", command: "npm test", output: "3 passing", excludeFromContext: false },
    { role: "bashExecution", command: "secret", output: "MUST NOT APPEAR", excludeFromContext: true },
    { role: "custom", content: [{ type: "text", text: "runtime note" }] },
    { role: "compactionSummary", summary: "old checkpoint" },
    { role: "branchSummary", summary: "branch checkpoint" },
    { role: "system", content: "system prompt is not conversation" },
    null,
  ];
  const text = serializeMessagesForCompaction(messages);
  assert.equal(
    text,
    [
      "[User]: Fix the parser",
      "[User]: See screenshot\n[image]",
      "[Assistant]: I will inspect the file.",
      '[Assistant tool calls]: read(path="src/parser.ts", limit=20); grep(pattern="token", flags=["i","m"])',
      "[Tool result]: file contents",
      "[User bash]: $ npm test\n3 passing",
      "[System note]: runtime note",
      "[Prior summary]: old checkpoint",
      "[Prior summary]: branch checkpoint",
    ].join("\n\n"),
  );
  assert.doesNotMatch(text, /SECRET|ONLY THINKING|MUST NOT APPEAR|system prompt is not conversation/);
});

test("serializeMessagesForCompaction truncates tool results at 2000 codepoints without splitting emoji", () => {
  const emoji = "😀";
  const prefix = "[Tool result]: ";
  const suffix = "\n\n[... 100 more characters truncated]";
  const long = emoji.repeat(2100);
  const out = serializeMessagesForCompaction([{ role: "toolResult", content: [{ type: "text", text: long }] }]);
  assert.ok(out.startsWith(prefix));
  assert.ok(out.endsWith(suffix));
  const kept = out.slice(prefix.length, out.length - suffix.length);
  assert.equal(kept, emoji.repeat(2000));
  assert.equal(Array.from(kept).length, 2000);
  assert.ok(out.isWellFormed());
  assert.ok(!out.includes("\uFFFD"));

  const exact = serializeMessagesForCompaction([{ role: "toolResult", content: [{ type: "text", text: emoji.repeat(2000) }] }]);
  assert.equal(exact, prefix + emoji.repeat(2000));
  assert.ok(!exact.includes("truncated"));

  const mixed = "ab" + emoji.repeat(1999);
  const mixedOut = serializeMessagesForCompaction([{ role: "toolResult", content: mixed }]);
  assert.equal(mixedOut, prefix + "ab" + emoji.repeat(1998) + "\n\n[... 1 more characters truncated]");
  assert.ok(mixedOut.isWellFormed());

  const custom = serializeMessagesForCompaction([{ role: "toolResult", content: [{ type: "text", text: emoji.repeat(7) }] }], 4);
  assert.equal(custom, prefix + emoji.repeat(4) + "\n\n[... 3 more characters truncated]");
  assert.ok(custom.isWellFormed());

  const bash = serializeMessagesForCompaction([{ role: "bashExecution", command: "cat big", output: "x".repeat(2005) }]);
  assert.ok(bash.startsWith("[User bash]: $ cat big\n"));
  assert.ok(bash.endsWith("\n\n[... 5 more characters truncated]"));
});

test("buildStructuredCompactionPrompt wraps conversation and requires the 9 sections and safeguards", () => {
  const bare = buildStructuredCompactionPrompt({
    conversationText: "[User]: hi",
    previousSummary: "   ",
    customInstructions: "   ",
  });
  assert.ok(bare.startsWith("<conversation>\n[User]: hi\n</conversation>\n\n"));
  assert.ok(!bare.includes("<previous-summary>\n"));
  assert.ok(!bare.includes("Additional focus from user:"));

  const full = buildStructuredCompactionPrompt({
    conversationText: "[User]: next",
    previousSummary: "OLD SUMMARY",
    customInstructions: "  focus on migrations  ",
  });
  assert.ok(
    full.startsWith(
      "<conversation>\n[User]: next\n</conversation>\n\n<previous-summary>\nOLD SUMMARY\n</previous-summary>\n\n",
    ),
  );
  assert.ok(full.endsWith("\n\nAdditional focus from user: focus on migrations"));

  const sections = [
    "1. Primary Request and Intent",
    "2. Key Technical Concepts",
    "3. Files and Code Sections",
    "4. Errors and Fixes",
    "5. Problem Solving",
    "6. User Constraints and Corrections",
    "7. Pending Tasks",
    "8. Work Completed",
    "9. Context for Continuing Work",
  ];
  let last = -1;
  for (const heading of sections) {
    const index = full.indexOf(heading);
    assert.ok(index > last, `missing or out of order: ${heading}`);
    last = index;
  }
  assert.match(full, /<analysis>\.\.\.<\/analysis>/);
  assert.match(full, /<summary>\.\.\.<\/summary>/);
  assert.match(full, /\[\.\.\. more characters truncated\]/);
  assert.match(full, /NEVER guess/);
  assert.match(
    full,
    /Output ONLY <analysis>\.\.\.<\/analysis> and <summary>\.\.\.<\/summary>; do NOT call any tools or continue the conversation\./,
  );
  assert.match(full, /<read-files>/);
  assert.match(full, /<modified-files>/);
  assert.match(full, /PRIOR checkpoint/);
  assert.match(full, /task board are attached separately by the harness/);
  assert.match(full, /security constraints verbatim/);
});

test("buildTurnPrefixCompactionPrompt requests the concise split-turn sections", () => {
  const prompt = buildTurnPrefixCompactionPrompt({
    conversationText: "[User]: continue",
    customInstructions: "docs only",
  });
  assert.ok(prompt.startsWith("<conversation>\n[User]: continue\n</conversation>\n\n"));
  assert.ok(prompt.includes("Original Request"));
  assert.ok(prompt.includes("Progress So Far"));
  assert.ok(prompt.includes("Context Needed to Continue"));
  assert.ok(prompt.endsWith("\n\nAdditional focus from user: docs only"));
  assert.ok(!prompt.includes("Primary Request and Intent"));
});

test("extractAssistantSummary joins text blocks and rejects invalid responses", () => {
  const ok = extractAssistantSummary({
    stopReason: "stop",
    content: [
      { type: "text", text: "<analysis>a</analysis><summary>Line one" },
      { type: "text", text: "Line two</summary>" },
    ],
  });
  assert.equal(ok, "Line one\nLine two");
  assert.equal(extractAssistantSummary({ stopReason: "length", content: [{ type: "text", text: "<summary>x</summary>" }] }), null);
  assert.equal(extractAssistantSummary({ stopReason: "error", content: [{ type: "text", text: "<summary>x</summary>" }] }), null);
  assert.equal(extractAssistantSummary({ stopReason: "toolUse", content: [{ type: "toolCall", name: "read", arguments: {} }] }), null);
  assert.equal(extractAssistantSummary(undefined), null);
});

test("runStructuredCompaction builds the request, strips analysis, and dual-writes file provenance", async () => {
  const event = makeEvent({
    fileOps: {
      read: new Set(["src/old.ts", "src/parser.ts"]),
      written: new Set(["src/fix.ts"]),
      edited: new Set(["src/parser.ts"]),
    },
    previousSummary: "OLD CHECKPOINT",
  });
  event.customInstructions = "keep error codes";
  const usage = { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, totalTokens: 165, cost: { total: 0.012 } };
  const calls = [];
  const logs = [];
  const ctx = makeCtx();
  const result = await runStructuredCompaction(event, ctx, {
    log: (msg) => logs.push(msg),
    complete: async (model, context, options) => {
      calls.push({ model, context, options });
      return {
        stopReason: "stop",
        content: [{ type: "text", text: "<analysis>scratchpad</analysis><summary>\n1. Primary Request and Intent: Fix the parser.\n</summary>" }],
        usage,
      };
    },
  });
  assert.equal(logs.length, 0);
  assert.ok(result?.compaction);
  assert.equal(result.compaction.firstKeptEntryId, "entry-42");
  assert.equal(result.compaction.tokensBefore, 12_345);
  assert.equal(
    result.compaction.summary,
    "1. Primary Request and Intent: Fix the parser.\n\n" +
      "<read-files>\nsrc/old.ts\n</read-files>\n\n" +
      "<modified-files>\nsrc/fix.ts\nsrc/parser.ts\n</modified-files>",
  );
  assert.doesNotMatch(result.compaction.summary, /<analysis>|scratchpad/);
  assert.deepEqual(result.compaction.details, {
    readFiles: ["src/old.ts"],
    modifiedFiles: ["src/fix.ts", "src/parser.ts"],
  });
  assert.deepEqual(result.compaction.usage, usage);

  assert.equal(calls.length, 1);
  const { model, context, options } = calls[0];
  assert.equal(model, ctx.model);
  assert.equal(context.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
  assert.equal(context.messages.length, 1);
  assert.equal(context.messages[0].role, "user");
  const prompt = context.messages[0].content[0].text;
  assert.ok(prompt.includes("<conversation>\n[User]: Please fix the parser.\n</conversation>"));
  assert.ok(prompt.includes("<previous-summary>\nOLD CHECKPOINT\n</previous-summary>"));
  assert.ok(prompt.includes("\n\nAdditional focus from user: keep error codes"));
  assert.ok(prompt.includes("1. Primary Request and Intent"));
  assert.ok(!prompt.includes("[Assistant tool calls]"));
  assert.equal(options.signal, event.signal);
  assert.equal(options.cacheRetention, "none");
  assert.equal(options.reasoning, "high");
  assert.match(options.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.deepEqual(Object.keys(options).sort(), ["cacheRetention", "reasoning", "sessionId", "signal"]);
});

test("runStructuredCompaction forwards reasoning only for reasoning models with thinking enabled", async () => {
  const seen = [];
  const complete = async (_model, _context, options) => {
    seen.push(options);
    return { stopReason: "stop", content: [{ type: "text", text: "<summary>ok</summary>" }] };
  };
  const cases = [
    [{ model: { provider: "p", id: "m", reasoning: false }, thinkingLevel: "high" }, undefined],
    [{ model: { provider: "p", id: "m", reasoning: true }, thinkingLevel: "off" }, undefined],
    [{ model: { provider: "p", id: "m", reasoning: true }, thinkingLevel: undefined }, undefined],
    [{ model: { provider: "p", id: "m", reasoning: true }, thinkingLevel: "medium" }, "medium"],
  ];
  for (const [overrides, expected] of cases) {
    const ctx = makeCtx(overrides);
    delete ctx.modelRegistry;
    const result = await runStructuredCompaction(makeEvent(), ctx, { complete });
    assert.ok(result, "compaction should succeed");
    const options = seen.at(-1);
    assert.equal("reasoning" in options, expected !== undefined);
    assert.equal(options.reasoning, expected);
    assert.equal(options.cacheRetention, "none");
    assert.equal(typeof options.sessionId, "string");
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test("runStructuredCompaction defaults to modelRegistry.streamSimple(...).result()", async () => {
  const seen = [];
  const ctx = makeCtx({
    modelRegistry: {
      streamSimple(model, context, options) {
        seen.push({ model, context, options });
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "<analysis>a</analysis><summary>Default path summary</summary>" }],
            usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 10, cost: { total: 0.5 } },
          }),
        };
      },
    },
  });
  const result = await runStructuredCompaction(makeEvent(), ctx);
  assert.ok(result);
  assert.equal(result.compaction.summary, "Default path summary");
  assert.deepEqual(result.compaction.details, { readFiles: [], modifiedFiles: [] });
  assert.deepEqual(result.compaction.usage, {
    input: 1,
    output: 2,
    cacheRead: 3,
    cacheWrite: 4,
    totalTokens: 10,
    cost: { total: 0.5 },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].model, ctx.model);
  assert.equal(seen[0].options.cacheRetention, "none");
  assert.equal(seen[0].options.reasoning, "high");
  assert.equal(typeof seen[0].options.sessionId, "string");
  assert.equal(seen[0].context.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
});

test("runStructuredCompaction catches streamSimple failures and logs the fallback reason", async () => {
  const logs = [];
  const ctx = makeCtx({
    modelRegistry: {
      streamSimple() {
        throw new Error("no credentials for provider");
      },
    },
  });
  const result = await runStructuredCompaction(makeEvent(), ctx, { log: (msg) => logs.push(msg) });
  assert.equal(result, undefined);
  assert.equal(logs.length, 1);
  assert.equal(logs[0], "[pi-orchestrator] structured compaction fallback: no credentials for provider");
});

test("runStructuredCompaction split turn summarizes history and prefix, combines usage, appends files", async () => {
  const event = makeEvent({
    isSplitTurn: true,
    messagesToSummarize: [{ role: "user", content: "Earlier history" }],
    turnPrefixMessages: [{ role: "user", content: "Mid-turn continuation" }],
    fileOps: { read: ["README.md"], written: [], edited: ["src/app.ts"] },
  });
  event.customInstructions = "Concise";
  const replies = [
    {
      stopReason: "stop",
      content: [{ type: "text", text: "<analysis>h</analysis><summary>HISTORY SUMMARY</summary>" }],
      usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, totalTokens: 127, cost: { total: 0.01 } },
    },
    {
      stopReason: "stop",
      content: [
        {
          type: "text",
          text: "<analysis>t</analysis><summary>- Original Request: docs\n- Progress So Far: half\n- Context Needed to Continue: rest</summary>",
        },
      ],
      usage: { input: 40, output: 10, cacheRead: 3, cacheWrite: 1, totalTokens: 54, cost: { total: 0.004 } },
    },
  ];
  const calls = [];
  const result = await runStructuredCompaction(event, makeCtx(), {
    complete: async (model, context, options) => {
      calls.push({ model, context, options });
      return replies[calls.length - 1];
    },
  });
  assert.ok(result);
  assert.equal(calls.length, 2);
  const firstPrompt = calls[0].context.messages[0].content[0].text;
  const secondPrompt = calls[1].context.messages[0].content[0].text;
  assert.ok(firstPrompt.includes("<conversation>\n[User]: Earlier history\n</conversation>"));
  assert.ok(firstPrompt.includes("Primary Request and Intent"));
  assert.ok(firstPrompt.includes("\n\nAdditional focus from user: Concise"));
  assert.ok(secondPrompt.includes("<conversation>\n[User]: Mid-turn continuation\n</conversation>"));
  assert.ok(secondPrompt.includes("Original Request"));
  assert.ok(secondPrompt.includes("Progress So Far"));
  assert.ok(secondPrompt.includes("Context Needed to Continue"));
  assert.ok(secondPrompt.includes("\n\nAdditional focus from user: Concise"));
  assert.ok(!secondPrompt.includes("Primary Request and Intent"));
  assert.equal(calls[1].context.systemPrompt, SUMMARIZATION_SYSTEM_PROMPT);
  assert.equal(
    result.compaction.summary,
    "HISTORY SUMMARY\n\n---\n\n**Turn Context (split turn):**\n\n" +
      "- Original Request: docs\n- Progress So Far: half\n- Context Needed to Continue: rest\n\n" +
      "<read-files>\nREADME.md\n</read-files>\n\n<modified-files>\nsrc/app.ts\n</modified-files>",
  );
  assert.deepEqual(result.compaction.usage, {
    input: 140,
    output: 30,
    cacheRead: 8,
    cacheWrite: 3,
    totalTokens: 181,
    cost: { total: 0.014 },
  });
});

test("runStructuredCompaction split turn without history uses the placeholder or previous summary", async () => {
  for (const [previousSummary, expectedPrefix] of [
    [undefined, "No prior history."],
    ["PRIOR", "PRIOR"],
  ]) {
    let calls = 0;
    const event = makeEvent({
      isSplitTurn: true,
      messagesToSummarize: [],
      previousSummary,
      turnPrefixMessages: [{ role: "user", content: "Turn prefix only" }],
    });
    const result = await runStructuredCompaction(event, makeCtx(), {
      complete: async () => {
        calls += 1;
        return {
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: "Original Request: x\nProgress So Far: y\nContext Needed to Continue: z",
            },
          ],
          usage: { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 8, cost: { total: 0.001 } },
        };
      },
    });
    assert.ok(result);
    assert.equal(calls, 1);
    assert.equal(
      result.compaction.summary,
      `${expectedPrefix}\n\n---\n\n**Turn Context (split turn):**\n\nOriginal Request: x\nProgress So Far: y\nContext Needed to Continue: z`,
    );
    assert.deepEqual(result.compaction.usage, {
      input: 5,
      output: 2,
      cacheRead: 1,
      cacheWrite: 0,
      totalTokens: 8,
      cost: { total: 0.001 },
    });
  }
});

test("runStructuredCompaction falls back safely on invalid responses and errors", async () => {
  const scenarios = [
    {
      name: "length stop",
      response: { stopReason: "length", content: [{ type: "text", text: "<summary>partial</summary>" }] },
      reason: /length/,
    },
    {
      name: "error stop",
      response: {
        stopReason: "error",
        errorMessage: "upstream 500",
        content: [{ type: "text", text: "<summary>bad</summary>" }],
      },
      reason: /upstream 500/,
    },
    {
      name: "tool call attempt",
      response: {
        stopReason: "toolUse",
        content: [
          { type: "text", text: "<summary>should not persist</summary>" },
          { type: "toolCall", id: "1", name: "read", arguments: { path: "x" } },
        ],
      },
      reason: /tool call/,
    },
    {
      name: "empty summary",
      response: {
        stopReason: "stop",
        content: [{ type: "text", text: "<analysis>only scratchpad</analysis><summary>   </summary>" }],
      },
      reason: /empty summary/,
    },
    {
      name: "no text blocks",
      response: { stopReason: "stop", content: [] },
      reason: /empty summary/,
    },
  ];
  for (const scenario of scenarios) {
    const logs = [];
    const result = await runStructuredCompaction(makeEvent(), makeCtx(), {
      log: (msg) => logs.push(msg),
      complete: async () => scenario.response,
    });
    assert.equal(result, undefined, scenario.name);
    assert.equal(logs.length, 1, scenario.name);
    assert.ok(logs[0].startsWith("[pi-orchestrator] structured compaction fallback: "), logs[0]);
    assert.match(logs[0], scenario.reason, scenario.name);
  }

  const logs = [];
  const thrown = await runStructuredCompaction(makeEvent(), makeCtx(), {
    log: (msg) => logs.push(msg),
    complete: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(thrown, undefined);
  assert.equal(logs[0], "[pi-orchestrator] structured compaction fallback: network down");

  const brokenLogger = await runStructuredCompaction(makeEvent(), makeCtx(), {
    log: () => {
      throw new Error("logger failed");
    },
    complete: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(brokenLogger, undefined);
});

test("runStructuredCompaction returns undefined early for aborted signals and missing inputs", async () => {
  const controller = new AbortController();
  controller.abort();
  let called = 0;
  const complete = async () => {
    called += 1;
    return { stopReason: "stop", content: [{ type: "text", text: "<summary>nope</summary>" }] };
  };
  const logs = [];
  const abortedEvent = makeEvent();
  abortedEvent.signal = controller.signal;
  assert.equal(
    await runStructuredCompaction(abortedEvent, makeCtx(), { complete, log: (msg) => logs.push(msg) }),
    undefined,
  );
  assert.equal(called, 0);
  assert.equal(logs.length, 0);

  assert.equal(await runStructuredCompaction(makeEvent(), makeCtx({ model: undefined }), { complete }), undefined);
  assert.equal(await runStructuredCompaction(makeEvent({ firstKeptEntryId: "" }), makeCtx(), { complete }), undefined);
  assert.equal(await runStructuredCompaction(undefined, makeCtx(), { complete }), undefined);
  assert.equal(called, 0);
});
