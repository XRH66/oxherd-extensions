// M2 扫雷：find_files / grep 的 glob 转换曾把自己生成的 "(?:.*/)?" 再次替换成乱码，所有带 **/ 的
// glob（包括会被补成 **/*.csv 的 *.csv）一律匹配不到。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
const mod = await import("./index.ts");
const { globToRegExp } = mod;

test("glob 转换：常见写法都能匹配", () => {
  const cases = [
    ["**/*.csv", "data/上海.csv", true],
    ["**/*.csv", "a.csv", true],
    ["**/*.csv", "a.csvx", false],
    ["data/*.csv", "data/北京.csv", true],
    ["data/*.csv", "data/sub/北京.csv", false],
    ["src/**/*.ts", "src/a/b/c.ts", true],
    ["src/**/*.ts", "src/c.ts", true],
    ["src/**", "src/a/b", true],
    ["?.md", "a.md", true],
    ["?.md", "ab.md", false],
    ["a+b(1).txt", "a+b(1).txt", true],
    ["**/*.{ts,tsx}", "src/a.tsx", true],
    ["**/*.{ts,tsx}", "src/a.js", false],
    ["{src,lib}/{a,b{1,2}}.ts", "lib/b2.ts", true],
    ["src\\*.ts", "src/a.ts", true],
    ["a{b}.ts", "a{b}.ts", true],
    ["app/[id]/*.tsx", "app/[id]/page.tsx", true],
    ["[ab].ts", "b.ts", true],
    ["[!ab].ts", "b.ts", false],
  ];
  for (const [glob, rel, want] of cases) assert.equal(globToRegExp(glob).test(rel), want, `${glob} vs ${rel}`);
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fast-search-"));
  fs.mkdirSync(path.join(root, "data"));
  fs.mkdirSync(path.join(root, "tools"));
  for (const n of ["上海.csv", "北京.csv"]) fs.writeFileSync(path.join(root, "data", n), "x,y\n");
  fs.writeFileSync(path.join(root, "tools", "a.py"), "def foo():\n  pass\n");
  fs.writeFileSync(path.join(root, "tools", "b.txt"), "def bar\n");
  const tools = new Map();
  mod.default({ registerTool: (d) => tools.set(d.name, d), on() {}, events: { on() {} } });
  const ctx = { cwd: root };
  const run = async (name, params) => {
    const r = await tools.get(name).execute("c1", params, undefined, () => {}, ctx);
    return r.content.map((c) => c.text).join("\n");
  };
  return { root, run };
}

test("find_files：*.csv 与 **/*.csv 都能找到中文名 csv", async () => {
  const { root, run } = setup();
  try {
    for (const pattern of ["*.csv", "**/*.csv", "data/*.csv"]) {
      const text = await run("find_files", { pattern });
      assert.match(text, /data\/上海\.csv/, pattern);
      assert.match(text, /data\/北京\.csv/, pattern);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("grep：glob 过滤生效，只搜 *.py", async () => {
  const { root, run } = setup();
  try {
    const text = await run("grep", { pattern: "def ", glob: "*.py" });
    assert.match(text, /tools\/a\.py/);
    assert.doesNotMatch(text, /b\.txt/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function workspace(files, body, options) {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "fast-search-"));
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
    const tools = new Map();
    mod.default({ registerTool: (d) => tools.set(d.name, d) }, options);
    const run = async (name, params, signal) => (await tools.get(name).execute("c1", params, signal, () => {}, { cwd: root })).content[0].text;
    try {
      await body({ root, run, grep: (params, signal) => run("grep", params, signal), find: (params) => run("find_files", params) });
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  };
}
const GBK = Buffer.from([0xb2, 0xe9, 0xd5, 0xd2, 0x0d, 0x0a]); // “查找”
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);

test("跳过的目录和大文件会说明，指名就能搜", workspace({
  "src/a.txt": "none", "build/b.txt": "needle", "Saved/Logs/c.log": "needle", "big.txt": `${"x\n".repeat(600_000)}needle`,
  "node_modules/d.txt": "needle", "big.exe": Buffer.alloc(1_100_000),
}, async ({ grep, find }) => {
  const text = await grep({ pattern: "needle" });
  assert.match(text, /^未在 1 个文件中找到「needle」/);
  assert.match(text, /没有搜索这些目录：Saved\/、build\/|没有搜索这些目录：build\/、Saved\//);
  assert.match(text, /过大的文件：big\.txt（/);
  assert.match(await grep({ pattern: "needle", path: "big.txt" }), /^big\.txt:600001: needle/);
  assert.match(await grep({ pattern: "needle", path: "build" }), /^build\/b\.txt:1/);
  assert.match(await grep({ pattern: "needle", glob: "Saved/**" }), /^Saved\/Logs\/c\.log:1/);
  assert.match(await find({ pattern: "b.txt" }), /未找到[^]*build\//);
  assert.match(await find({ pattern: "build/*.txt" }), /^build\/b\.txt/);
}));

test("UTF-16 和 GBK 文件也能搜", workspace({ "u.txt": utf16("第一行\r\n查找"), "g.txt": GBK, "bin.dat": Buffer.from([1, 0, 2, 0xb2]) }, async ({ grep }) => {
  const text = await grep({ pattern: "查找" });
  assert.match(text, /g\.txt:1: 查找/);
  assert.match(text, /u\.txt:2: 查找/);
}));

test("花括号、反斜杠和相对搜索目录的写法都能匹配", workspace({ "src/app/a.ts": "needle", "src/app/b.tsx": "needle", "src/c.js": "needle" }, async ({ root, grep, find }) => {
  assert.equal((await find({ pattern: "**/*.{ts,tsx}" })).split("\n").length, 2);
  assert.match(await find({ pattern: "src\\app" }), /src\/app\/a\.ts/);
  assert.match(await find({ pattern: `${root}\\src\\*.js` }), /^src\/c\.js$/);
  assert.equal((await grep({ pattern: "needle", glob: "*.{ts,tsx}" })).split("\n").length, 2);
  assert.match(await grep({ pattern: "needle", glob: "app/*.ts", path: "src" }), /^src\/app\/a\.ts:1/);
}));

test("看不懂的写法直接报错，不回答未找到", workspace({ "a.ts": "x" }, async ({ find, grep }) => {
  await assert.rejects(find({ pattern: "!*.ts" }), /不支持的匹配写法/);
  await assert.rejects(grep({ pattern: "x", glob: "*.@(ts|js)" }), /不支持的匹配写法/);
  await assert.rejects(find({ pattern: "../*.ts" }), /相对路径/);
}));

test("过滤条件没有匹配到文件、正则没开时都说清楚", workspace({ "a.ts": "foo" }, async ({ grep }) => {
  assert.match(await grep({ pattern: "foo", glob: "*.py" }), /没有搜索任何文件：范围内没有符合「\*\.py」/);
  assert.match(await grep({ pattern: "foo|bar" }), /isRegex: true/);
  assert.match(await grep({ pattern: "foo|bar", isRegex: true }), /^a\.ts:1/);
}));

test("找文件给出最新的，并说明总数", workspace(Object.fromEntries(Array.from({ length: 42 }, (_, i) => [`d/${String(i).padStart(2, "0")}.md`, ""])), async ({ root, find }) => {
  for (let i = 0; i < 42; i += 1) fs.utimesSync(path.join(root, "d", `${String(i).padStart(2, "0")}.md`), 1000 + i, 1000 + i);
  const lines = (await find({ pattern: "*.md", maxResults: 2 })).split("\n");
  assert.deepEqual(lines, ["d/41.md", "d/40.md", "…（共 42 个，按修改时间只显示最新的 2 个）"]);
}));

const disaster = { "a.txt": "aaa ok", "b.txt": `${"a".repeat(40)}!` };
test("灾难性正则：不卡住主线程，超时停下并保留已找到的", workspace(disaster, async ({ grep }) => {
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 20);
  const text = await grep({ pattern: "^(a+)+( ok)?$", isRegex: true });
  clearInterval(timer);
  assert.match(text, /^a\.txt:1: aaa ok\n搜索超过 1 秒，已停下，结果不完整/);
  assert.ok(ticks > 10, `主线程只跑了 ${ticks} 次`);
}, { timeoutMs: 1000 }));

test("取消搜索立即生效", workspace(disaster, async ({ grep }) => {
  const started = Date.now();
  await assert.rejects(grep({ pattern: "^(a+)+$", isRegex: true }, AbortSignal.timeout(200)), /已取消/);
  assert.ok(Date.now() - started < 3000);
}));
