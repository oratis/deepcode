# ADR 0006：模型请求用自己的请求循环，SDK 只留流解码与错误类

- 日期：2026-12-23
- 状态：**Accepted，已实施**
- 代码：`packages/core/src/providers/chat-completions.ts`

## 背景

VS Code 的 app-server 包上限是 786,432 字节（见[发布门禁](../design/release-gates-v1.md)），实测 784,898。其中 `openai` SDK 占 167,878：`client.mjs` 会带进全部 API 资源和 `lib/` 下的辅助类，而 DeepCode 只用一个接口，即流式 `chat.completions.create`。

## 决策

1. 从包的公开导出引入 `openai/core/streaming`、`openai/core/error` 和 `openai/version`。SSE 解码与错误文案仍由 SDK 负责。
2. 请求循环自己写：重试、退避、超时、取消和请求头，行为与 SDK 7.5.0 一致。唯一有意的不同：取消会立刻结束重试前的等待，SDK 则要等到时间走完，服务器要求时最长 60 秒。
3. `chat-completions.test.ts` 用同一组场景分别运行 SDK 与自己的循环，逐项比较请求、请求头、等待时间、输出和错误。SDK 升级改变任何一项，测试会失败；导出路径消失，类型检查和打包会失败。

付款依赖的两点不变（[ADR 0005](0005-x402-payments.md)）：402 不重试；注入的 `fetch` 看得到每一次请求，包括重试。

## 备选

| 选项                         | `openai` 剩余 | 不选的原因                                                             |
| ---------------------------- | ------------- | ---------------------------------------------------------------------- |
| 完全自写，去掉 SDK           | 0             | 只比现方案再省约 5 KB，却要自己维护 SSE 解码和错误文案                 |
| 用 esbuild 插件替换 SDK 模块 | 约 54 KB      | 省得更少；发布的代码与测试运行的代码不同；三个打包脚本都要维护同一列表 |

## 结果

| 包                             | 之前      | 之后    |
| ------------------------------ | --------- | ------- |
| VS Code app-server             | 784,898   | 629,656 |
| 桌面 sidecar                   | 823,305   | 668,064 |
| CLI（`dist/npm/package` 入口） | 1,014,658 | 852,893 |

三个打包脚本都没有改动，上限也没有提高。

与之前的差别只有三处：

- 在重试等待期间取消，立即生效。
- 打包后的 User-Agent 从压缩过的类名（如 `Z/JS 7.5.0`）变为 `OpenAI/JS 7.5.0`，与未打包时一致。
- 环境变量 `OPENAI_LOG` 不再输出 SDK 的请求日志。它的 `info` 和 `debug` 写到 stdout，而那里是 app-server 的协议通道。

## 回滚

在 `deepseek.ts` 里改回 `new OpenAI(...).chat.completions.create(...)`。接口、配置和会话格式都没有变化，`openai` 仍是依赖。包会回到之前的大小。
