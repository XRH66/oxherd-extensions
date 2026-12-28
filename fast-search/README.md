# pi-fast-search

> 纯 Node 实现的只读代码搜索与找文件工具，不经过 PowerShell / cmd。
>
> Fast read-only grep and find_files tools in pure Node.js (no shell quoting issues).

## 功能

- `grep`：按正则或纯文本搜索文件内容。
- `find_files`：按通配符找文件。
- 匹配写法：`*`、`**`、`?`、`[ab]`、`{a,b}`，正反斜杠都可以；看不懂的写法（如 `!` 排除）直接报错，不会回答“未找到”。
- 能搜 UTF-8、带 BOM 的 UTF-16 和 GBK 文本；二进制文件跳过。
- 不进入 `.git`、`node_modules`。常见的生成目录（`dist`、`build`、`Saved` 等）、链接目录默认跳过，`grep` 还跳过超过 1 MB 的文本文件，结果里会说明；用 `path` 指名就能搜（单个文件上限 100 MB）。
- 在单独的线程里搜索，不会卡住其他会话；超过 20 秒自动停下，`grep` 会返回已找到的部分。
- 不经过 shell，没有 Windows 下的引号转义问题。
- 两个工具都是只读的，可以并行调用，配合 `pi-permission-mode` 时不需要逐次确认。

## 在 Oxherd 里

默认带，可以不带。不带它时，新会话没有 `grep`、`find_files` 两个工具，只能在命令行里用 `rg`、`fd`。

## 安装

和其他扩展一起装，见[总说明](../README.md#安装)。改动见[总的更新记录](../CHANGELOG.md)，1.4.0 以前的见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](../LICENSE) © 2026 XRH66
