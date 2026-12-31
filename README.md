# oxherd-extensions

> [Oxherd](https://github.com/XRH66/oxherd) 自带的 11 个 [Pi](https://github.com/earendil-works/pi) 扩展。装了 Oxherd 的不用再装，这里给只用 Pi 的人。
>
> The 11 Pi extensions bundled with Oxherd, for people who use Pi on its own. Oxherd users already have them.

| 扩展 | 作用 | 单独用 Pi 时 |
| --- | --- | --- |
| [pi-orchestrator](pi-orchestrator/README.md) | 任务清单与当场检查、失败处理、收尾把关、重复调用拦截 | 能用 |
| [xh-resilience](xh-resilience/README.md) | 出错续跑、额度用完换备用模型、流式复读/膨胀熔断与静默看门狗、后台任务卡住提醒、合并唤醒 | 能用 |
| [permission-mode](permission-mode/README.md) | 只读、逐次确认、放行三档授权，以及计划模式 | 能用 |
| [checkpoint](checkpoint/README.md) | 改文件前留底，`/rewind` 回滚 | 能用 |
| [fast-search](fast-search/README.md) | 只读的 `grep` 和 `find_files` 工具 | 能用 |
| [ptc-mode](ptc-mode/README.md) | `codemode` 的三档开关 | 能用 |
| [dcc-mutex](dcc-mutex/README.md) | 拦下对 `.psd`、`.blend` 等二进制资产的直接改写 | 能拦；接入软件要有 Oxherd |
| [subagent-control](subagent-control/README.md) | 子智能体开关，单独停止某一个 | 要先装 `pi-subagents` |
| [cua-control](cua-control/README.md) | 桌面操控工具的开关 | 要先接上 dsh-cua |
| [xh-suggest](xh-suggest/README.md) | 预测用户的下一句 | 只写文件，看不到效果 |
| [xh-quota](xh-quota/README.md) | 查订阅账号的用量 | 只写文件，看不到效果 |

## 安装

```bash
pi install git:github.com/XRH66/oxherd-extensions
```

更新：`pi update git:github.com/XRH66/oxherd-extensions`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 只用其中几个

装好后 11 个默认全部启用。运行 `pi config` 可以逐个关闭；也可以在 `~/.pi/agent/settings.json` 里只列要用的：

```json
{
  "packages": [
    {
      "source": "git:github.com/XRH66/oxherd-extensions",
      "extensions": ["checkpoint/index.ts", "fast-search/index.ts"]
    }
  ]
}
```

## 从旧仓库换过来

原来的 11 个仓库（`pi-checkpoint`、`pi-orchestrator` 等）不再更新。先卸掉旧的再装这个，否则同一个扩展会加载两遍：

```bash
pi remove git:github.com/XRH66/pi-checkpoint
```

设置和记录都在 `~/.pi/agent/` 里，换过来以后照样能用。

## 测试

用 Node.js 24 自带的测试运行器，不用安装依赖：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
