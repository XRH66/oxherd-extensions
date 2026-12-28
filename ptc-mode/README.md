# pi-ptc-mode

> 三档切换 Pi 自带的 codemode（程序化调用工具），切换时不破坏前缀缓存。
>
> Three-level switch for Pi's built-in codemode (programmatic tool calling) without breaking the prompt cache.

## 功能

- `/ptc [off | hybrid | only | status]`：
  - `off`：拦下对 `codemode` 的调用；
  - `hybrid`：普通工具与 `codemode` 都可用；
  - `only`：在本次请求里提示模型尽量用 `codemode`（提示不写进会话记录）。
- 切换不改工具列表也不改系统提示，前缀缓存保持有效；设置写进 `~/.pi/agent/settings.json` 和会话记录。

## 在 Oxherd 里

默认带。目前 Oxherd 的界面还按它在的情况显示，不要单独关掉。不带它时，新会话用不了程序化调用工具；以前设成“标准”的老会话反而又能调用 `codemode`。

## 安装

和其他扩展一起装，见[总说明](../README.md#安装)。改动见[总的更新记录](../CHANGELOG.md)，1.4.0 以前的见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。
依赖 Pi 1.10 自带的 `codemode` 扩展。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](../LICENSE) © 2026 XRH66
