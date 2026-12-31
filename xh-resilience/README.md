# pi-xh-resilience

> 模型出错后自动续跑、额度用完换备用模型、流式复读/参数膨胀熔断与静默看门狗、后台任务卡住告警、多个后台任务结束时合并唤醒。
>
> Auto-resume after passing model errors, a backup model when the quota runs out, streaming repetition/stall circuit breaker, background-task stall watchdog and coalesced task wake-ups for Pi.

本扩展来自 Oxherd 桌面应用（基于 Pi 的 Windows 桌面端）。下面列的功能单独安装也能用；Oxherd 会额外读取它写的状态文件，在界面上显示。

## 功能

- 自动续跑：模型调用因断网、限流或模型服务繁忙中断、Pi 完全停下后，分别等 30 / 60 / 120 秒重试最多 3 次，对方说了要等多久就按对方说的等（超过 10 分钟不自己等）；成功一次或你发一条新消息就清零。`/xh-resume [on | off | cancel | status]` 控制，`cancel` 只取消正在等的那一次。
  - 正在等待的续跑在重载或重启后保留；过期超过 10 分钟就不再自动发送，改为告警，请点“继续”。
  - 额度用完或次数用完时，可以换用你指定的备用模型继续，不会自动换回；没指定就停下。
  - 次数用完会记一条告警，会话不算完成。
- 流式复读熔断与静默看门狗：流式输出陷入连续复读、递增编号 JSON 键循环或轻量控制工具参数超过 32 KB 膨胀时，主动中止当前回复、在 `context` 钩子里清洗脏 `toolCall` 参数并按出错续跑链路自动重试；同时监测首包等待超时（默认 180 秒）与非工具执行期的流中静默超时（默认 90 秒），工具执行期间自动暂停计时，并严格区分看门狗中止与用户主动停止。
- 自动唤醒有上限：连续几轮没有进展就暂停并提醒你。后台任务跑成了、改成了文件、任务清单里又做完一项，都算有进展。
- 后台任务卡住告警：普通 `bg_run` 任务长时间没有输出时（默认 10 分钟，`XH_BG_STALL_MINUTES`）提醒一次；输出恢复后重新计时。模型可以用 `xh_bg_expect_quiet` 声明某个任务预计会安静多久。
- 合并唤醒：同一时间窗里结束的多个后台任务只唤醒模型一次（`XH_BG_COALESCE=off` 关闭，`XH_BG_COALESCE_MS` 调窗口，上限 15 秒）。
- 模型正在回复时到期的提醒先暂存，等它停下再核对，过期的不再报。

## 在 Oxherd 里

必带。不带它时，模型因断网、限流或服务繁忙出错停下后不会自动续跑；额度用完或续跑次数用尽时，也不会换用备用模型。

## 安装

和其他扩展一起装，见[总说明](../README.md#安装)。改动见[总的更新记录](../CHANGELOG.md)，1.4.0 以前的见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。
卡住告警与合并唤醒依赖 `pi-background-tasks`（`bg_run`）。

## 配置

设置写在 `~/.pi/agent/xh-config/xh-resilience.json`，下一轮对话生效，没写的用默认值：

```json
{ "values": { "coalesceSeconds": 5 } }
```

| 键 | 默认 | 取值 | 环境变量 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `coalesceSeconds` | `5` | 1–15 | `XH_BG_COALESCE_MS` | 后台完成通知合并（秒）。后台任务陆续结束时，等待该时长后合并唤醒一次。环境变量 XH_BG_COALESCE_MS 以毫秒为单位，XH_BG_COALESCE=off 可关闭合并。 |
| `stallBaseMinutes` | `10` | 0–1440 | `XH_BG_STALL_MINUTES` | 默认静默阈值（分钟）。未声明静默时长且无法判断任务节奏时，连续无新输出达到该时长即视为疑似卡住。0 表示关闭卡住检测。 |
| `stallGapFactor` | `3` | 1–10 | `XH_BG_STALL_GAP_FACTOR` | 按任务节奏放宽的倍数。未声明静默时长的任务，阈值取“默认阈值”和“该任务当前最长输出间隔 × 该倍数”中的较大值，最多 24 小时。 |
| `stallProcessCheck` | `true` | `true` / `false` | `XH_BG_STALL_PROCESS_CHECK` | 进程仍活动时不视为卡住。静默达到阈值后，间隔 30 秒两次检查任务进程树的 CPU 时间和读写字节，仍在增长则重新计时，不提醒。 |
| `stallEscalate` | `true` | `true` / `false` | `XH_BG_STALL_ESCALATE` | 同一任务第二次静默时仅提醒，不唤醒。同一任务连续第二次静默时不再唤醒模型，改为通知“任务疑似卡住，建议停止”。关闭后每次静默均唤醒模型。 |
| `maxAutoTurns` | `6` | 1–50 | `XH_MAX_AUTO_TURNS` | 自动唤醒上限（轮）。没有用户消息时，自动开启的轮次连续达到该值仍无进展则暂停并提醒。有进展时重新计数，累计最多为该值的 10 倍，发送任意消息后清零。 |
| `resumeAttempts` | `3` | 0–10 | `XH_RESUME_ATTEMPTS` | 出错续跑次数。因网络中断、限流或模型服务繁忙停止后，自动续跑的最多次数。依次等待 30、60、120 秒，服务要求更长时间时以服务为准。0 表示不续跑。 |
| `backupModel` | 空 | `provider/model` | `XH_BACKUP_MODEL` | 额度用完后的备用模型。额度用完或续跑次数用尽时，当前会话切换到该模型继续。 |
| `streamGuardEnabled` | `true` | `true` / `false` | `XH_STREAM_GUARD` | 流式复读与参数膨胀熔断。模型流式输出陷入连续复读、递增字段循环或控制工具参数异常膨胀时自动中止，清理脏参数并尝试重试。 |
| `streamFirstByteSeconds` | `180` | 0–1800 | `XH_STREAM_FIRST_BYTE_SEC` | 模型首包等待超时（秒）。发出请求后等待模型首个流式分片的超时秒数；超时后自动断流重试。0 表示关闭。 |
| `streamIdleSeconds` | `90` | 0–1800 | `XH_STREAM_IDLE_SEC` | 模型流式输出静默超时（秒）。模型已开始输出后，非工具执行期连续无新内容达到该秒数则视为半开假死，自动断流重试。0 表示关闭。 |

设置文件里写了的优先于环境变量。本扩展把有效值与来源写到同目录的 `xh-resilience.schema.json`。

## 代码结构

| 文件 | 内容 |
| :--- | :--- |
| `index.ts` | 接 Pi 的事件，注册命令 |
| `autoResume.ts`、`resumeRules.ts` | 出错续跑 |
| `streamGuard.ts` | 流式复读/膨胀检测、首包与流中静默看门狗、脏 `toolCall` 上下文清洗 |
| `modelErrors.ts` | 是哪一类错误、该等多久 |
| `modelSwitch.ts` | 换用备用模型 |
| `backgroundTasks.ts`、`bgTaskInfo.ts` | 跟踪后台任务，接管完成唤醒 |
| `watchdog.ts`、`processTree.ts` | 卡住检测与进程检查 |
| `wakeQueue.ts` | 什么时候把排队的事件发给模型 |
| `arbiter.ts`、`arbiterEvents.ts`、`arbiterStateFile.ts` | 自动消息的统一队列、上限、告警与状态文件 |
| `progress.ts` | 自动开启的一轮有没有进展 |
| `branchScan.ts` | 启动或重载后读会话历史 |
| `sessionHold.ts` | 是否在等用户回答，或收尾检查没过 |
| `hostRuntime.ts` | 各部分共用的时钟、定时器、文件与进程查询、当前设置 |
| `xhConfig.ts`、`extensionSettings.ts` | 设置项定义、读取与校验 |
| `testKit.ts` | 测试共用的搭场景代码 |

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](../LICENSE) © 2026 XRH66
