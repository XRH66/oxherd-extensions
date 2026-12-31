# 更新记录

11 个扩展共用一个版本号。1.4.0 以前每个扩展各记各的，见各自文件夹里的 `CHANGELOG.md`。

## [1.4.3] - 2026-12-31

- xh-resilience：新增 `streamGuard.ts`，支持流式递增编号 JSON 键复读、周期复读与轻量控制工具 32 KB 参数膨胀熔断，首包等待（默认 180 秒）与非工具执行期流中静默（默认 90 秒）看门狗断流重试，以及 `context` 阶段自动清洗脏 `toolCall` 参数；新增 `streamGuardEnabled`、`streamFirstByteSeconds`、`streamIdleSeconds` 3 项扩展设置。

## [1.4.2] - 2026-12-29

- permission-mode：只读规划（`readonly`）模式下向 `<plan_mode>` 动态注入五段式规划指引（其他模式不占上下文），`submit_plan` 新增可选参数 `context`、`reusedUtilities`、`verification`。
- pi-orchestrator：新增工程行为纪律与按启用工具条件注入的防错规则（`promptProfile`），以及九段式结构化压缩与 `<analysis>` 草稿剥离（`compactionStyle`）。
- dcc-mutex：把 `.spm`（SpeedTree 工程）加入二进制资产保护，拦截直接写入、覆盖和删除。
- cua-control：新增 `oxherd_look`、`oxherd_show`、`oxherd_page`，智能体可以在右栏查看标签、打开网页和文件、读取并操作网页。
- cua-control：新增 `oxherd_kit`，可以装、开关、移除技能和 MCP，每次都会先请用户确认；`oxherd_look` 增加 `kit`，列出装了哪些技能和 MCP。
- cua-control：新增 `oxherd_session`，可以换模型、改思考档位、在这轮结束后压缩并接着做、改会话名；换模型、改档位和压缩会先请用户确认；`oxherd_look` 增加 `usage`（上下文用量和额度）和 `models`（能换的模型）。
- cua-control：MCP 要登录时，把登录页开在 Oxherd 的右栏；没有窗口接手时照旧用外部浏览器。安装需要登录的 MCP 时，自动在配置里写明登录方式。
- permission-mode：标准确认的确认框写明在哪个网站对什么元素做什么；自己会弹确认框的工具不再重复问；脚本里用到 `oxherd_*` 时逐个操作问，只看不改的不问。
- checkpoint：`write` 成功时在结果的 `details.lineStats` 里返回新增、删除行数；二进制、超过 1 MB、改动行太多或原文件读不到时不提供。

## [1.4.1] - 2026-12-28

- checkpoint：退回到更早的消息后，重启也留在那里；新增 `/rewind message <消息编号>`，还原那一轮和之后改过的文件。
- xh-resilience：退回到更早的消息后，后台任务结束不再自己叫醒智能体，通知留到下一条消息时带上。
- subagent-control：开关改名为“智能体团队”，功能不变。

## [1.4.0] - 2026-12-28

- 原来的 11 个仓库合成这一个，一条命令全部装上，功能不变。从旧仓库换过来的办法见 [README](README.md#从旧仓库换过来)。
