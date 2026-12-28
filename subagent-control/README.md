# pi-subagent-control

> 按会话开关子代理协作，单独停止某个子代理。
>
> Session-scoped on/off switch for pi-subagents, plus a command to stop a single running subagent.

## 功能

- `/subagent-toggle [on | off | status]`：打开或关闭子代理工具（含派出新会话的 `spawn_session`、`dispatch_relay`），不消耗模型 token。
- `/subagent-stop <运行编号> [子项编号]`：停下一个正在运行的子代理，其他的继续跑，不消耗模型 token。后台运行、当前这一轮里的运行都能停；后台编排里的某一个用“编排编号 + 子项编号”。没停成会发通知说明原因。模型会得知是你停的，不会当成故障去排查或重试。
- 命令名特意避开 `pi-subagents` 自带的 `/subagents`。
- 开关状态写进会话记录，恢复会话、回到更早的消息、分叉时都保持。
- 最后一次切换同时存为新会话的默认，没单独选过的会话跟着默认走。

## 在 Oxherd 里

默认带。目前 Oxherd 的界面还按它在的情况显示，不要单独关掉。不带它时，按会话关闭子智能体的开关不再生效，以前停用的会话又能派出子智能体；也不能再用 `/subagent-stop` 单独停止正在运行的子智能体。

## 安装

和其他扩展一起装，见[总说明](../README.md#安装)。改动见[总的更新记录](../CHANGELOG.md)，1.4.0 以前的见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。
需要已安装 `pi-subagents`。

## 许可证

[MIT](../LICENSE) © 2026 XRH66
