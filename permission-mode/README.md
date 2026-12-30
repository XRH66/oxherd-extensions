# pi-permission-mode

> 按会话切换执行权限（只读 / 逐次确认 / 放行），并提供先规划后动手的计划模式。
>
> Session-scoped permission modes (readonly / confirm / full) and a plan mode for Pi.

## 功能

- `/perm [readonly | confirm | full]`：
  - `readonly`：拦下写文件、改文件、shell 命令、后台任务和会改动东西的 MCP 工具，只留读取、搜索和规划类工具；`codemode` 脚本可以跑，脚本里的每一步单独检查；
  - `confirm`：只读工具自动放行，其余先弹窗问用户。别的开关本来就会拦的直接拦下，不弹窗；批准过的 `codemode` 脚本，里面的写入和命令不再逐个问；脚本里用到操作 Oxherd 的工具（`oxherd_*`）时不问整段，改为逐个操作问；
  - `full`（默认）：工作区内的操作直接执行。
- `/plan`：进入只读规划模式，模型先调研并用 `submit_plan` 工具提交方案，用户批准后才解锁编辑。
- 只读规划（`readonly`）模式下，每次运行前扩展都会在系统提示词的 `<plan_mode>` 段注入五段式规划指引（背景与原因、单一推荐方案与步骤、涉及文件与边界、复用既有模块与函数、验证方式），要求模型只调研、不执行；其他模式不注入该段，不占 token。`submit_plan` 除 `title`、`summary`、`steps`、`affectedFiles`、`requestedMode` 外，还接受可选的 `context`、`reusedUtilities`、`verification`，一并显示在确认框里。
- 模式写进会话记录，恢复会话、回到更早的消息、分叉时都保持；每次运行前都会按会话记录重新同步，切换命令本身不调用模型。

## 在 Oxherd 里

必带。不带它时，写文件和跑命令都直接放行，没有只读和逐次确认。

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
