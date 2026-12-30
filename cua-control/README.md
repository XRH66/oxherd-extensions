# pi-cua-control

> 按会话开关电脑操控（dsh-cua）工具，并提供操作 Oxherd 右栏、网页、技能/MCP 和当前会话的 `oxherd_look`、`oxherd_show`、`oxherd_page`、`oxherd_kit`、`oxherd_session`。
>
> Session-scoped on/off switch for the dsh-cua computer-use MCP tools, plus `oxherd_look`, `oxherd_show`, `oxherd_page`, `oxherd_kit` and `oxherd_session` for operating Oxherd's own interface.

## 功能

- `/cua [on | off | status]`：打开或关闭本会话的电脑操控能力，不消耗模型 token。
- 关闭时拦下电脑操控工具的调用：来自 `dsh-cua` MCP 服务的（名称以 `dsh-cua__` 开头），以及其他名称以 `cua_` 开头的。
- 开关状态写进会话记录，恢复会话、回到更早的消息、分叉时都保持。
- 最后一次切换同时存为新会话的默认，没单独选过的会话跟着默认走。

## 操作 Oxherd 自己的界面

Oxherd 的界面服务正在运行时，多出五个工具，用来操作右栏和里面的网页、管理技能和 MCP、改当前会话，不受 `/cua` 开关影响：

- `oxherd_look`：`open` 看右栏开着哪些标签，`page` 读一个网页的文字和编号，`kit` 列出装了哪些技能和 MCP 的开关与连接状态，`usage` 看上下文用量和各账号额度，`models` 列出当前模型、思考档位和能换的模型；`page` 可以带 `shot` 附截图路径。
- `oxherd_show`：在右栏打开网页、工作区文件或面板，切到已开着的标签，或关掉自己开的网页；打开网页会直接返回读到的内容。
- `oxherd_page`：在网页里连续点击、填写、选择、按键、滚动、拖动、悬停或等文字出现，一次可以连着做几步，返回变化。
- `oxherd_kit`：`add_skill`、`add_mcp`、`on`、`off`、`remove` 装、开关、移除技能和 MCP；每次都会先弹确认框，写明名字、范围、来源文件夹、文件数或要运行的命令，密钥只显示 `••••`。含空值或占位密钥的 MCP 先存为关闭并打开 MCP 页，由用户填写。开启的 MCP 在本会话立即连接（打开会话时已在配置里的用 `<名字>_now` 注册），关闭或移除会断开本会话自己注册的连接。
- `oxherd_session`：改当前会话。`model` 换成有账号的模型（写 `provider/id`、唯一 id 或 id/名字的一段；找不到或有多个时列出最多 12 个候选），`thinking` 改思考档位，`compact` 在这一轮结束后压缩并自动接着做，`rename` 直接改会话名。前三项都会先请用户确认；压缩排除中止或用户改主意的情况，失败会通知原因而不重试。子智能体不能改会话设置。

工具先以 `codemode` 可用的延迟形式登记，不占每次请求的声明；`codemode` 没有登记或被 `/ptc` 拦下时改为直接登记。网页内容只当资料，截图存成文件返回路径。

## 在 Oxherd 里

默认带。目前 Oxherd 的界面还按它在的情况显示，不要单独关掉。不带它时，按会话关闭桌面操控的开关不再生效，以前停用的会话里又能调用电脑操控工具。

## 安装

和其他扩展一起装，见[总说明](../README.md#安装)。改动见[总的更新记录](../CHANGELOG.md)，1.4.0 以前的见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。
需要已接入名为 `dsh-cua` 的 MCP 服务；没有它时本扩展什么也不做。

## 许可证

[MIT](../LICENSE) © 2026 XRH66
