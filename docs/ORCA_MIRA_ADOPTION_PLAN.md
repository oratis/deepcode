# 仿照 Orca 与 Mira 的改造方案

> 日期：2026-12-22。基线：`main@e4be75f`（v0.5.3）。决策见 [ADR 0004](adr/0004-parallel-workspaces.md)。
> 与 [Harness 方案](HARNESS_TRANSFORMATION_PLAN.md) 的关系：本方案是它的产品层，不另起架构；工作区归入 H08，客户端协议归入 H10。

## 1. 结论

DeepCode 目前是“一次看一个会话的 agent”。Orca 和 Mira 是“同时管很多 agent 的工作台”。要补的不是模型能力，是三件事：

1. **工作区**：一个任务对应一个 worktree 和一个分支，能长期存在、列出和归档。
2. **并行**：多个会话同时跑，切走不打断。
3. **“需要我”队列**：所有会话里等我批准、等我回答、失败和完成的事排成一条。

先做这三件，再做审查闭环，最后做多 agent 协作。DeepCode 已有而两家没有的是系统级沙箱、文件契约和变更账本，改造时全部保留。

## 2. 参照对象

- **Orca**：[stablyai/orca](https://github.com/stablyai/orca)，MIT，Electron 桌面端。
- **Mira**：[mira.pro](https://mira.pro/)，原名 Mirasim，闭源。不是 Telegram 上的同名助手。

产品事实取自 [LISA 仓库 2026-12-11 的调研](https://github.com/oratis/LISA/tree/main/docs/research/t4-agent-workspaces-2026-12)，本次没有安装或运行这两个产品。Orca 的代码如需借用，保留 MIT 声明；Mira 只参考公开文档描述的行为，不复制其代码、素材和文案。

## 3. 差距

| 能力           | Orca / Mira                    | DeepCode 现状（代码位置）                                                                                                                                                    | 处理          |
| -------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 任务级工作区   | 每任务一个 worktree，侧栏可见  | 只有会话内的 EnterWorktree，建在系统临时目录（[worktree](../packages/core/src/worktree/index.ts)）                                                                           | 第 1 期       |
| 并行会话       | 核心卖点                       | app-server 能同时跑多个线程；桌面端丢弃非当前线程的事件（[protocol-agent](../apps/desktop/src/lib/protocol-agent.ts)），运行时锁住导航（[App](../apps/desktop/src/App.tsx)） | 第 1 期       |
| “需要我”队列   | Mira 的主打                    | 审批只在当前会话里弹出                                                                                                                                                       | 第 1 期       |
| 环境准备脚本   | `orca.yaml` 的 setup           | 无                                                                                                                                                                           | 第 1 期       |
| 端口隔离       | Orca 明确不做                  | 无                                                                                                                                                                           | 第 1 期，超出 |
| 审查闭环       | 行内批注批量回传、提交、PR、CI | 有 findings 应用与回退；diff 只对 HEAD；没有批注、提交和 PR                                                                                                                  | 第 2 期       |
| 跨会话消息     | Mira 有大小上限和四种断路器    | 只有进程内后台任务（[tasks](../packages/core/src/tasks/manager.ts)）                                                                                                         | 第 3 期       |
| 多方案选优     | Orca 有                        | 无                                                                                                                                                                           | 第 3 期       |
| 目标室         | Mira：先定规格、人确认、再执行 | 有 plan 模式，没有任务图                                                                                                                                                     | 第 3 期       |
| 持久终端、预览 | Orca 有                        | 有跨轮 shell，没有 PTY 面板                                                                                                                                                  | 第 4 期       |
| 手机与远程     | 两家都有                       | 无；协议目前是单客户端 stdio                                                                                                                                                 | 第 4 期       |

**不照搬**：默认跳过权限；多账号轮换；转售 token 或积分；厂商托管云；多人同会话。前两项与本仓库的安全约束或厂商条款冲突，后三项需要先有托管服务。

## 4. 分期

### 第 1 期：工作区、并行、需要我（本批实施）

协议契约已随本方案落地：[workspaces.ts](../packages/protocol/src/workspaces.ts)、[attention.ts](../packages/protocol/src/attention.ts)。两边按契约并行开发。

**W1 后端**（`packages/core/src/workspaces`、`apps/server`、`apps/cli`）

- 工作区登记在数据目录，worktree 默认建在 `<数据目录>/worktrees`，不再放临时目录。
- 创建时把 `baseRef` 解析成固定提交；按 `.worktreeinclude` 复制被忽略的文件；给每个工作区留一段端口。
- 准备脚本沿用 hook 的做法：脚本原文的哈希经用户批准后才运行，改一个字就要重新批准。
- 归档只移除干净的 worktree，永远保留分支；有未提交内容时拒绝并说明。
- 队列由服务端汇总；超过 `maxParallelTurns` 的回合排队。
- CLI：`deepcode workspace create|list|status|archive`。

**W2 桌面端**（`apps/desktop/src`）

- 切换会话不再打断正在跑的回合；后台会话的事件继续归档到各自的状态里。
- 侧栏按工作区分组；新建会话时可选“在新工作区里做”。
- “需要我”面板：可以直接批准、回答、打开对应会话；图标显示待处理数。
- 服务端没有声明能力时，隐藏入口，其余行为与现在一致。

**验收**

1. 同一仓库发起三个任务，出现三个 worktree 和三个分支，主工作区的文件不变。
2. 任务 A 等待批准时切到任务 B 继续对话；队列里能看到 A，批准后 A 继续。
3. 工作区里有未提交改动时归档被拒绝，文件和分支都在。
4. 陌生仓库里的准备脚本不会自动运行。

### 第 2 期：审查闭环

diff 以 `baseCommit` 为基准；行内批注攒成一轮发给 agent；提交、推送、建 PR 走 `gh`，每次都要人确认；CI 失败可以一键交给 agent。

### 第 3 期：多 agent 协作（依赖 H08、H12）

会话间消息带大小上限、频率上限、跳数上限和重复检测；同一任务跑 N 份再比较；目标室先出规格，人确认后才执行，预算到顶就停。

### 第 4 期：终端、预览、远程（依赖 H10）

PTY 面板、dev server 预览、手机审批。远程访问要先完成鉴权设计，不能把现在的 stdio 协议直接暴露到网络。

## 5. 风险

| 风险                             | 处理                                                 |
| -------------------------------- | ---------------------------------------------------- |
| worktree 不等于沙箱              | 每个工作区照常套用沙箱和权限，不因为“隔离了”就放宽   |
| 后台会话的审批被忽略             | 队列以服务端为准，事件只作提醒，客户端收到后重新读取 |
| 并行放大费用                     | `maxParallelTurns` 默认 4；第 3 期前不做自动多开     |
| 磁盘占用                         | 列表显示工作区数量；只提示清理，不自动删除           |
| app-server 体积逼近 768 KiB 预算 | 第 1 期不加运行时依赖，合并前跑 `pnpm release:check` |

回滚：两项能力都由 `initialize` 声明。关掉声明，客户端就回到现有界面；已建的 worktree 是普通 Git worktree，可以用 Git 直接管理。
