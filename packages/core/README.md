# @deepcode/core

DeepCode 的 TypeScript 内核包：agent loop、DeepSeek provider、tools、config、sessions、MCP、sandbox、hooks、skills、plugins、tasks 与 worktrees。

> 当前架构见 [Harness 实施进度](../../docs/HARNESS_IMPLEMENTATION_PROGRESS.md) 与 [ADR 0028](../../docs/adr/0028-one-path.md)，早期的运行时整理见 [`docs/CODEX_ALIGNMENT_PLAN.md`](../../docs/CODEX_ALIGNMENT_PLAN.md)。原始模块规划保留在 [`docs/DEVELOPMENT_PLAN.md`](../../docs/DEVELOPMENT_PLAN.md) 中作为历史快照。

## 当前状态

主要模块均已有实现与测试。CLI、`-p` 与 app-server 共用 `runtime/compose.ts` 的一份组装；desktop、VS Code、LSP、网页端、ACP 与 SDK 是 app-server 协议的客户端。provider、凭据、agent loop、tools、permissions、hooks、sandbox、MCP 与 plugins 都由受信任的 Node host 统一组装，renderer 不运行模型或工作区变更逻辑。

关键入口：

- `src/runtime/`：`compose.ts` 组装，`tool-execution.ts` 是唯一执行工具的地方，`host.ts` 运行一轮。
- `src/agent.ts`：host 内部使用的 agent loop。
- `src/providers/`：DeepSeek provider 与 capability/pricing。
- `src/tools/`：内置工具和 registry。
- `src/harness/tool-dispatcher.ts`：mode、permissions 与 hook gate。
- `src/sessions/`：会话日志、快照，以及旧格式的只读读取。
- `src/config/`：多层 `settings.json` loader。
- `src/sandbox/`：macOS sandbox-exec 与 Linux bwrap/network isolation。

## API 入口

这个包不发布。它向其他包提供什么、怎样扩展，见 [`docs/core-api.md`](../../docs/core-api.md)。新增交互界面应实现 `@deepcode/protocol` 客户端。不要在 renderer、编辑器 extension host 或 LSP 进程中复制 provider/tool 组装。
