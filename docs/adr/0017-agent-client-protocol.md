# ADR 0017：用独立适配层接入 Agent Client Protocol

- 日期：2026-12-27
- 状态：**Accepted，已实施**
- 方案：[Harness 改造方案](../HARNESS_TRANSFORMATION_PLAN.md) H11 与 §6.3
- 依赖：[ADR 0011](0011-session-mcp-connections.md) 的会话级 MCP，[ADR 0014](0014-one-composition.md) 的统一组装，[ADR 0016](0016-web-host.md) 的 `createAppServer`
- 代码：`apps/server/src/acp/`、`apps/cli/src/acp-cmd.ts`
- 用户文档：[DeepCode inside your editor](../acp.md)

## 背景

Zed、JetBrains 等编辑器用 Agent Client Protocol（ACP，协议版本 1）接入外部代理。它是 JSON-RPC 2.0，跑在 stdio 上，由编辑器启动代理进程。我们的 app-server v1 是另一套协议，两边的能力不完全重合。

## 决策

1. **适配层只是 app-server 的又一个客户端。** `AcpAgent` 用 `thread/*`、`turn/*`、`approval/respond` 等既有方法，把事件翻译成 `session/update`。它不接触执行、权限与存储，因此权限策略仍只有一处。两套协议不共用消息类型。
2. **ACP 会话就是线程。** `sessionId` 等于线程 id。编辑器可以列出、打开在终端或桌面端开始的会话，但只能在会话自己的文件夹里打开。
3. **只有我们给出的选项能放行。** 审批的答复必须是 `selected`，且选项是这次请求里提供的；报错、未知结果、已取消的回合一律按拒绝处理。“总是允许”只在服务端给出规则时出现，选项名写出这条规则。
4. **编辑器带来的 MCP 服务只存在内存里，也不进入 app-server 协议。** MCP 服务在沙箱之外运行，只有启动我们的那个程序有权要求启动它；网页等其他客户端不能。条目里可能有密钥，所以不落盘、不写日志。
5. **映射不了的明确拒绝。** 图片与音频、多个文件夹、第二个并发回合都返回错误。客户端不支持表单时，模型根本拿不到 `AskUserQuestion`，会改在回答里提问；我们不拿审批框代替提问，因为有的编辑器会自动放行审批，等于替用户选了第一项。
6. **审批带上它所属的工具调用。** `approval.requested` 新增可选的 `itemId`。编辑器据此把按钮放在那次调用旁边。子代理的调用客户端没有见过，适配层就为它单独展示一条。
7. **没有密钥时回 `auth_required`，并说明怎么设置。** 登录在终端完成，`authenticate` 只检查是否已完成。密钥不经过编辑器。

## 能力对照

| ACP                                                           | DeepCode                                                                      |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `session/new`、`load`、`resume`、`list`、`close`、`set_title` | 线程的新建、读取并重放、恢复、列表、停止并断开 MCP、重命名                    |
| `session/prompt`、`session/cancel`                            | `turn/start`、`turn/interrupt`；取消后一定回 `cancelled`                      |
| 停止原因                                                      | 令牌与预算上限 → `max_tokens`，步数上限 → `max_turn_requests`，其余失败回错误 |
| `session/request_permission`                                  | 审批                                                                          |
| `elicitation/create`                                          | `AskUserQuestion`                                                             |
| 模式、模型、思考强度（`modes` 与 `configOptions`）            | 回合输入的 `mode`、`model`、`effort`                                          |
| `plan`、`agent_thought_chunk`、`usage_update`、`notice`       | `TodoWrite`、推理、上下文占用、警告                                           |
| `fs/*`、`terminal/*`                                          | 不使用：读写与命令走我们自己的策略、账本和沙箱                                |
| `session/delete`、`session/options`、子代理与压缩通知         | 未提供，也不宣称                                                              |

## 备选

| 选项                     | 不选的原因                                             |
| ------------------------ | ------------------------------------------------------ |
| 用官方 TypeScript 库     | 多一个依赖和它的版本节奏；我们只需要约 150 行 JSON-RPC |
| 让 app-server 直接说 ACP | 会把 v1 协议绑在别人的版本上，桌面端的能力也没有地方放 |
| 用编辑器的 `fs/*` 读写   | 能看到未保存的内容，但绕过文件约定、改动账本与回退     |
| 用审批框代替提问         | 见决策 5                                               |

## 迁移与回滚

- 没有数据迁移。`itemId` 是可选字段，旧客户端忽略它。
- 要退回：还原本次提交，并在编辑器里删掉这个代理。会话仍可在其他客户端打开。
