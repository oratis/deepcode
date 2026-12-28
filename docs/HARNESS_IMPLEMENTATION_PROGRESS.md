# Harness 改造实施进度

> 更新：2026-12-28（Asia/Shanghai）。对应 [完整方案](HARNESS_TRANSFORMATION_PLAN.md) 和 [ADR 0003](adr/0003-plugin-composed-harness.md)。
> H01–H04 已随 v0.5.0 发布。H05–H14 已经实现，在 #309–#331 中等待审查与合并，尚未发布。结论见[结案报告](#h14清理与结案2026-12-28)，下方是各工作包当时的验收记录。

## 工作包状态

| 工作包 | 状态                               | 交付与下一步                                                                                  |
| ------ | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| H00    | 已完成，用户已批准进入实施         | 方案、源码研究、ADR、运行时契约与文档入口                                                     |
| H01    | 已实现；本机安全与回归门禁通过     | 一个强制执行服务，接通 native/SDK/插件桥/MCP serve/hook MCP；插件默认隔离与撤销               |
| H02    | 原型已完成；本机打包与性能门禁通过 | 官方 Cordis 4.1.0、最小 kernel、生命周期测试、browser/CJS/sidecar/VSIX 原型                   |
| H03    | 已实现统一准入与 profile 基线      | 真实入口接入 AppBootstrap、固定安全根、严格 schema、只收紧 patch、空闲重载及 last-good 检查点 |
| H04    | 已实现 journal 与兼容适配基线      | v2 单写、双读、跨进程租约、durable 边界、只读导入、故障恢复与桌面数据接口                     |
| H05    | 已实现                             | 运行中插话、旧输出移出与摘要的检查点、请求记录与重建；引擎登记制，native loop 是其中之一      |
| H06    | 已实现；真实模型验收待做           | 模型目录与服务商改为登记，用户可加自己的服务商；工具沿用已有的登记表                          |
| H07    | 已实现；领域插件形式随 H05/H06     | MCP 连接归会话、重连与收尾、真实状态、同名优先级、hook 与 `mcp serve` 的取消                  |
| H08    | 已实现；VS Code 仍不跨轮保留 shell | 变更账本与冲突安全回滚、跨轮 shell、后台任务的归属与停止、token 预算、调度器防重              |
| H09    | 已实现                             | CLI 会话、`-p` 与 app-server 共用一份组装，请求逐字节一致                                     |
| H10    | 已实现                             | 本机网页端、令牌认证、断线续传、回合归属与接管、`WebConnection` 客户端                        |
| H11    | 已实现                             | ACP 适配层、带类型的 SDK、VS Code 的会话恢复                                                  |
| H12    | 已实现；界面插槽只有卡片           | 安装、升级、回退、移除是一次事务并先列出能力；插件工具、卡片、作者工具、样例、桌面端安装      |
| H13    | 已实现；真实模型与安装包验收待做   | 许可证与物料清单、性能基线、不再随长度变慢的会话日志、会话检查与导入、升降级演练              |
| H14    | 已实现；待发布后观察两个版本       | 删去旧实现、架构检查进入 `pnpm lint`、桌面端不再自己改会话、结案报告                          |

H01/H02 的 Linux 内核测试与 Linux 打包结果待 CI；CI 已添加同一原型门禁。本机为 macOS arm64，未启动 Docker daemon，也没有把 Linux 参数构造当作内核隔离实测。没有修改 Rust、用户会话文件或执行真实模型付费请求。

## H01：统一执行与安全边界

### 实现落点

| 路径                                                                                                                                   | 改动                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [tool-execution.ts](../packages/core/src/runtime/tool-execution.ts)                                                                    | 新增 `ToolExecutionService`：权限/模式/contract/hooks、审批、不可变参数、一次性 admission、写路径复检、取消、deadline/drain、snapshot、spill、ledger、事件 |
| [agent.ts](../packages/core/src/agent.ts)、[tool-runner.ts](../packages/core/src/runtime/tool-runner.ts)                               | 删除两套重复执行实现；native 保留先审批再并行只读/串行写的调度，SDK adapter 使用同一服务并保留私有取消信号和历史事件投影                                   |
| [host.ts](../packages/core/src/runtime/host.ts)                                                                                        | 每 turn 建立执行 scope，运行结束撤销并 drain；客户端不能通过 turn options 注入自己的 executor                                                              |
| [capability-bridge.ts](../packages/core/src/plugins/capability-bridge.ts)                                                              | 一个共享的插件 RPC adapter。REPL、headless、app-server 仅绑定 turn scope，不再直接调用工具 handler                                                         |
| [serve.ts](../packages/core/src/mcp/serve.ts)                                                                                          | MCP 请求执行也进入服务；请求取消/断连关闭会撤销执行；自定义 gate 只能额外拒绝，不能代替基础策略                                                            |
| [dispatcher.ts](../packages/core/src/hooks/dispatcher.ts)、[wireup.ts](../packages/core/src/plugins/wireup.ts)                         | hook MCP/agent 回调绑定当前执行 scope；外部插件 command hook 经过 Bash broker；HTTP POST hook 暂明确拒绝                                                   |
| [subprocess.ts](../packages/core/src/plugins/runtime/subprocess.ts)、[isolation.ts](../packages/core/src/plugins/runtime/isolation.ts) | 默认 OS 隔离、环境白名单、加密随机 token、RPC 大小/并发限制、进程组清理和入站请求撤销                                                                      |
| [tool-dispatcher.ts](../packages/core/src/harness/tool-dispatcher.ts)                                                                  | auto classifier 的 allow 继续经过 PreToolUse，不再提前跳过 hook                                                                                            |

只有执行服务在这些生产入口中调用 `ToolHandler.execute`。工具内部实现、单元测试和用户明确审阅的宿主 command/http hook 属于不同边界，不把 JavaScript 类型或一次 gate 回调视为 OS 隔离。

### 执行契约

- 服务冻结每次调用的参数副本，审批和执行使用相同输入。admission 由私有 WeakMap 保存、只能消费一次，不能伪造或重复使用。
- `ToolExecutionBinding` 没有启动期/turn 间隙权限；每次 RPC 使用实际 turn 的 mode、contract、sandbox、signal。并发 turn 无法从旧 RPC 协议识别所属会话时，拒绝歧义请求，不猜测权限所有者。session-aware RPC 在后续 profile/extension 工作包补齐。
- native、SDK、CLI/server 插件桥和 `mcp serve` 使用同一拒绝/执行/结算实现。subagent 也经 `runAgent` 创建同类服务，继承父级工具上限、模式、contract、审批、sandbox、deadline、spill 与 ledger。
- 审批取消后，即使 UI 迟到返回 allow，也不能开始写入。工具超时先 abort，再最多等待 2 秒清理；不响应取消的可信进程内 handler 会使 scope 返回 `cleanup_incomplete` 并永久撤销，不能报告成功或继续执行。JavaScript 本身不能强制杀死任意进程内代码。
- snapshots/spill/ledger 使用该入口实际提供的 session/store/sink。没有 session 的 MCP 不伪造持久会话/rollback 引用；subagent 的改动记到启动它的会话（见文末 H08），独立 job 的会话归属仍属于 H08。既有 ledger 写失败的 best-effort 语义尚未升级为 durable journal。
- hook MCP 使用 active scope，不保留上一 turn 的权限。递归 hook/tool 调用有拒绝路径，避免等待自己的串行队列。

### 插件进程与兼容变化

默认、`{mode: 'workspace-write'}` 和 `{mode: 'read-only'}` 都启用独立插件隔离；只有明确的 `danger-full-access` 或旧 `enabled:false` 退出 OS 隔离，`mode` 优先于 `enabled`。

macOS 使用专门的 deny-default profile：安装目录和 Node runtime 只读、每进程私有 HOME/TMP 可写、直接网络和 fork 不开放；Linux 使用 bwrap 的 mount/net/pid namespace 与最小只读运行时映射。宿主 workspace 不直接挂入插件。隔离工具缺失或平台不支持时拒绝启动，不自动裸跑。插件的运行依赖应包含在安装目录中，不能依赖任意宿主全局模块路径。

子进程使用 `process.execPath`，只带固定 PATH/LANG、私有 HOME/TMP 和 RPC token，不继承 `NODE_OPTIONS`、代理变量或任意 provider/cloud token。副作用通过 broker 请求后，受到普通工具策略约束；用户明确批准的 Bash 仍是现有 Bash 权限边界，这不是“Bash 能访问的任何秘密也会被自动隐藏”的保证。

停止时先撤销 RPC 和 pending invoke，abort 入站能力请求，再 TERM/KILL 进程组并等待清理。即使 leader 先退出也终止同组后代；临时目录在清理完成后删除。显式 full-access 运行的是用户信任代码，不能承诺控制恶意脱离进程组的代码。日志只写 stderr，JSON-RPC stdout 不夹杂插件 log 文本。

以下收紧有意改变旧绕过行为，升级时应可见：

1. 启动期和 turn 间隙的插件 fs/bash/fetch 请求被拒绝；已有运行中请求会随 scope 撤销。
2. 外部插件 command hook 使用 Bash broker；外部 HTTP POST hook 因当前 broker 仅支持 GET 而明确失败。用户已审阅的 settings command/http hook 保持原信任语义。
3. 插件 fetch 拒绝 body 或非 GET 方法，不再静默忽略参数。
4. 任意 `mcp serve` 自定义 `allowed:true` gate 不再扩大基础权限；需要授权时使用 `buildMcpGate` 的显式配置。无人审批时 ask 始终拒绝。
5. `bypassPermissions` 保留既有显式模式语义；file-contract deny、sandbox 和 hook deny 仍有效。本次不把 permission mode 偷换成新的外部 API。

### 安全测试证据

[统一执行回归](../packages/core/src/runtime/tool-execution.test.ts) 对 native、SDK adapter、共享 plugin bridge、MCP in-memory 真实协议和 service 五条入口运行同一矩阵：plan、permission deny、contract deny、read-only sandbox、无人审批、symlink 逃逸、hook deny、auto allow 后 hook deny、snapshot/ledger、spill、取消和 cooperative deadline。

另外验证一次性 admission、审批期间参数/路径变化、迟到审批、SDK 私有 signal 与事件投影、uncooperative cleanup、跨 turn/并发绑定拒绝、hook 的旧回调覆盖和递归拒绝。[原有 tool-runner 回归](../packages/core/src/runtime/tool-runner.test.ts) 继续覆盖 hardlink、审批后换链、最终路径检查时取消、额外可写目录和跨 turn snapshot 序号；[agent 测试](../packages/core/src/agent.test.ts) 保留 subagent contract/权限上限等回归。

[真实插件测试](../packages/core/src/plugins/runtime/subprocess.test.ts) 在本机原生沙箱验证外部文件读写、自改写和已监听回环端口访问被拒绝，环境变量白名单、错误 token/畸形 frame、RPC 撤销、忽略 TERM 的后代和 leader 先退出时的进程组清理。测试在外层工具沙箱内不能创建嵌套沙箱/监听端口，因此最终结果来自允许这些本地测试能力的执行环境；没有把 EPERM 环境错误当成产品通过。

## H02：实际 Cordis 依赖与最小 kernel

新增 [packages/kernel](../packages/kernel/src/index.ts)，直接使用 `@deepseek-ai/cordis` 的 Context、plugin/Fiber、inject/provide、effect 与 isolate。adapter 仅做声明图预检、明确失败与生命周期编排，不另造 DI，也尚未接替生产 `RuntimeHost`。

| 项目              | 实际结果                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| 发布包            | `@deepseek-ai/cordis@4.1.0`，MIT                                                                  |
| registry tarball  | `https://registry.npmjs.org/@deepseek-ai/cordis/-/cordis-4.1.0.tgz`                               |
| SHA-512 integrity | `sha512-CJrjNyBkKn1SfvBQUcgFYKFnLjS+uKrhdMsbHU60xabvi12d+xQ+IQSNlME5Z+B+4Zi6n4BDknKY94tEPeo47w==` |
| SHA-256 tarball   | `3b0099a6aa9b0b52c3e199042acf6f1ae195c5690f7de11aa61171bca7752eca`                                |
| 锁定闭包          | Cordis 4.1.0、`@deepseek-ai/cosmokit@1.9.0`、`@standard-schema/spec@1.1.0`，完整性均在 pnpm lock  |
| 未引入            | 可选 loader/include peers、Zstd、原生锁、Node 24 或 pnpm 11                                       |
| 许可              | [第三方 notices](../packages/kernel/THIRD_PARTY_NOTICES.md)，原型服务 bundle 和候选 VSIX 保留     |

通过 `npm pack --ignore-scripts` 取实际发布 tarball 并计算哈希；包内有 32 个文件及 MIT LICENSE。**发布包不等同研究 commit `39163dd3`**：8 个 src 文件存在差异，包括 ValidationError、注入 metadata 和 dispose 状态更新。这里选择已固定且受测的 registry 产物，不声称包含研究提交中的全部修复。

[生命周期测试](../packages/kernel/src/index.test.ts) 覆盖真实注入与 async 子 scope 释放、缺依赖/循环/重复服务/重复 ID 的启动前拒绝、初始化失败回收、漏 provision、卸载错误上报、isolate 不回退父服务。候选失败保留旧图由 `AppBootstrap.reload` 承担，测试在 `runtime/bootstrap.test.ts`。

发布物的 `FiberState` 是被擦除的 const enum；isolated TypeScript/esbuild 无法运行时 import。adapter 使用固定版本的 ACTIVE 数值并测试 uid/服务可见性。Cordis 卸载异常默认写 logger，adapter 收集并以 AggregateError 向宿主报告，避免把日志当成成功卸载。原型里的 `KernelSlot` 已在 H14 删去，它的作用由 `AppBootstrap` 取代；外部独占资源迁移、配置 schema、可信 root owner 校验、异步启动超时监管仍属于 H03/H08，不能把原型用于第三方任意代码。

## 打包与性能证据

运行 [spike-harness-kernel.mjs](../scripts/spike-harness-kernel.mjs) 构建现有 app-server 与加入 kernel fixture 的候选 CJS，打包真实 VSIX，并在临时目录、无 node_modules、`PATH=''` 下使用复制的 Node 22 runtime 执行 initialize 和关闭；macOS 复制 runtime 做 ad-hoc codesign。desktop 变体保持 `forceFileCredentials:true`。浏览器 fixture 在不含 process/require/Buffer 的 VM 中完成 boot/dispose。

固定本机环境：Node **22.23.4**、pnpm **9.12.0**、macOS arm64。基线和候选各 **11 次新进程/新 HOME**，交替次序，完整样本与数值见 [H02 实测 JSON](research/harness-h02-packaging-report.json)。这是冷进程启动，不是清空 OS 文件缓存后的磁盘冷启动。性能不包含厂商模型请求。

| 指标                        |       基线 | Cordis 候选 |  增量 |
| --------------------------- | ---------: | ----------: | ----: |
| app-server CJS (含 notices) |    706,096 |     740,525 | 4.88% |
| VSIX (含 notices)           |    218,798 |     231,127 | 5.63% |
| initialize 中位数 (ms)      |      45.08 |       47.66 | 5.73% |
| 启动 RSS 中位数 (bytes)     | 73,351,168 |  74,203,136 | 1.16% |

extension 为 31,814 bytes；browser kernel 为 30,809 bytes；desktop sidecar initialize 为 48.66 ms。

既有预算继续为 extension 64 KiB、app-server 768 KiB、VSIX 256 KiB；initialize 5 秒、metadata 2 秒、diff 10 秒。原型额外断言 server/VSIX/initialize 中位数/RSS 增量均不超过 15%。真实 Tauri 安装器签名、公证、安装更新和 Linux 结果不是本机这次 prototype 的结论。

## 可复现验证与当前边界

使用 Node 22 / pnpm 9：

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
DEEPCODE_SDK_SMOKE=1 pnpm --filter @deepcode/app-server exec vitest run src/engines/claude-sdk.smoke.test.ts
pnpm release:check
pnpm spike:harness-kernel /tmp/deepcode-h02-report.json
pnpm docs:check
git diff --check
```

最终本机结果：

| 门禁                                    | 结果                                                                            |
| --------------------------------------- | ------------------------------------------------------------------------------- |
| Frozen lock 安装                        | 通过，新增闭包锁定为 3 个包，无可选 loader/native 依赖                          |
| typecheck / lint / build                | 通过                                                                            |
| 全工作区 `pnpm test`                    | **1,865 passed / 23 skipped**，156 个测试文件通过；平台/opt-in 跳过未伪装成实测 |
| SDK executable smoke                    | **2 passed**，单独开启全量命令中跳过的 SDK smoke                                |
| `release:check`                         | 通过，包括真实 VSIX、初始化/恢复、metadata/diff、薄客户端与桌面能力扫描         |
| `spike:harness-kernel`                  | 通过；含版权 notices 后，所有既有包体预算与 15% 增量目标均满足                  |
| format / docs / diff / 本次文档本地链接 | 通过                                                                            |

测试记录日期是 2026-11-17，仅是本工作区验收，不替代未运行的远端 CI。

没有改 Rust，所以没有用 Rust 构建冒充 H01/H02 的测试。SDK smoke 使用已安装 SDK、回环 Messages fixture 和假 key；未验证外部厂商可用性。Linux CI 会安装 bwrap 并执行同一测试和 H02 门禁；本机平台不适用或显式 opt-in 的测试跳过会原样记录。

## H03：统一 bootstrap/profile

`RuntimeHost` 现在是 `AppBootstrap` 的迁移 facade。真实 CLI/headless/app-server 入口加载同一 profile schema；默认分别为 interactive/headless/app-server，Tauri/VS Code 分发入口分别选择 desktop/editor。所有现有 native/SDK host turn 都经 Cordis 固定根图准入。根服务核验实际实现引用及固定 owner/version，不接受配置提供的同名 owner 标签。

实现：

- `runtime/profile.ts`、`profile-loader.ts`：严格 schemaVersion=1、固定 base-coding、字段来源、受信 workspace、工具 allow 交集/deny 并集、配置快照。
- `runtime/bootstrap.ts`：无工具/provider 副作用的候选图、缺根服务拒绝、turn 代际固定、忙碌重载拒绝、失败保留当前图、last-good profile 原子保存、关闭时取消并排空。
- CLI `--profile`、`profile inspect` 与 completion；默认入口及 app-server 复用同一实现。生产 sidecar/VSIX 现在包含实际 Cordis，并保留第三方版权 notices。

H03 是固定第一方 bundle 的组合准入，不开放任意 host plugin 配置。Web/SDK/ACP entrypoint 尚未实现，不能作为可启动 profile 伪报。MCP/skills/memory 领域的既有组合 adapter 仍存在，按 H07/H09 移入完整领域插件；H05 的 request/context 配置指纹会继续扩展当前 profile generation。

## H04：session-v2 journal

实现：

- `sessions/journal.ts`：版本化 envelope、单调 seq、eventId、runEpoch、payload 校验、JSONL 已提交前缀与 SHA-256、原子 manifest、纯模型/timeline/资源投影；未知必要语义拒绝续写。
- `sessions/lease.ts`：不可覆盖的租约代次，完整 owner 文件以 hard link 独占发布；不删除 stale owner、不用 TTL、不接管 live/unknown owner。AsyncLocalStorage 关联实际 writer scope，结束后的迟到写入拒绝。
- `sessions/importer.ts`：旧 TS/Rust 共享读屏障、版本/engine 检测、两次 source hash、私有资源复制与 snapshot 引用重定位、manifest 发布前不可见、幂等重试。迁移不改旧文件。
- `SessionManager`：默认 dual-read/single-write、v2 snapshot/SDK 资源位置、checkpoint 保留完整事实、故障恢复、归档与显式删除边界。
- `RuntimeHost` / `runAgent` / `ToolExecutionService`：完整 turn writer 所有权，input/model/turn、完整 message、审批、tool intent/result 的 durable 边界。提交 intent 失败不执行工具；取消终态在 drain 后确认；cleanup_incomplete 隔离会话。
- `CanonicalThreadStore`：新 UI snapshot 作为 journal 事件保存，旧 threads-v1 只读；app-server 从入队到 terminal 持同一租约，第二个 host 在入队前被拒绝；崩溃遗留 in-progress 标成 interrupted，已提交消息保留，不重放工具。
- 桌面数据 adapter：能力协商 `sessionJournal`，rename 与带 checksum/资源路径校验的文件历史走 app-server，旧 sidecar 才 fallback。未改 Rust，也没有让 renderer 接触凭据。

旧 native JSONL 可直接续写到独立 v2；旧 SDK continuation 与 snapshot-only 历史因缺少完整旧 writer 屏障保留只读、拒绝自动迁移。旧 thread snapshot 的丰富过程不冒充完整导入，缺失事实有记录。新 v2 SDK 继续绑定私有 engine、拒绝跨 engine/fork。

详细配置、限制与降级步骤见 [使用与迁移说明](HARNESS_RUNTIME_GUIDE.md)。新 journal 不包括 token delta；每 step 请求快照、完整上下文生产者、job 状态机和 retention 继续由 H05/H08 接入。没有宣称 SDK 内部请求可重放或完成 H13 的最终 backend 切换。

## H03/H04 验收记录

边界测试覆盖：profile 恶意字段/重复配置/权限放宽、所有当前 profile 的真实 host 启动、缺失安全根、空闲代际切换、last-good 保持、关闭取消；实际两个 Node 进程的 writer 排他、SIGKILL 恢复、同时争抢唯一接续者；未提交尾修复与已提交损坏拒绝；三类旧 JSONL 的源字节不变、导入失败不发布、重复导入、未来版本/SDK 绑定拒绝；intent 提交失败不执行、result 提交失败不报成功；跨 host 入队/取消/终态租约；rename 与 snapshot 私有 blob 校验。

| 门禁                             | 最终结果                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------- |
| 全仓 `pnpm test`                 | **1969 passed / 23 skipped，166 files passed**；包括同工作区界面改动         |
| 真实 SDK 本机 fixture smoke      | **2 passed**；覆盖真实 SDK 工具桥与会话恢复，不访问外部模型服务              |
| typecheck / lint / format:check  | 通过                                                                         |
| build / desktop production build | 通过                                                                         |
| release:check                    | 通过：extension 49,100 B，app-server 769,856 B，VSIX 245,277 B；既有预算不变 |
| docs:check / git diff --check    | 通过                                                                         |

现有 `spike:harness-kernel` CI 门禁也已复核通过：当前 baseline 上的 prototype 增量为 server 0.65%、VSIX 1.00%、initialize 5.58%、RSS 0.49%；browser kernel smoke 通过。该复核使用当前 H03/H04 baseline，不替换上文历史 H02 测量。

结构化结果见 [H03/H04 验证记录](research/harness-h03-h04-validation.json)。仅记录本机 Node 22.23.4 / pnpm 9.12.0 / macOS arm64 实测；Linux 内核与其他文件系统仍以 CI 为准。没有改 Rust，未重跑 cargo。

## 回滚与下一步（写于 v0.5.0）

H03/H04 已接入当前入口；完整插件化 backend 默认切换仍未发生。回滚前停止当前 host，保留 sessions-v2，使用旧 native 文件继续旧版；v2 后续追加不会倒灌。无效 profile 修复或显式恢复 last-good，不自动选择更宽权限。H01 强制执行边界不可通过架构回滚关闭；用户 worktree 不参与存储清理。

下一工作包是 H05 agent/context：typed registry、inbox、每 step 请求快照、context checkpoint 与 model/UI 投影分离。界面优化由独立 chat 实施，进度见其专项文档，不把该工作等同于 H10/H11 后端完成。

## v0.5.0 发布收敛（2026-11-17）

本次将 H00–H04 与独立界面 chat 的成果统一发布。版本已同步到 core、CLI、desktop、Tauri、Cargo 和 VSIX，CHANGELOG 明确旧会话兼容及回滚边界。独立审查分别覆盖执行/bootstrap、journal/server、发布打包、桌面 UI 和 VS Code UI；修复后重新运行相关门禁，以 PR 最终 CI 和 tag workflow 结果作为合并/发布证据。

发布渠道沿用仓库现有规则：当前没有 Apple、npm 或 updater 发布密钥，因此本次交付 GitHub Release、VSIX 与源码，不声称发布 npm、签名 DMG 或自动更新包。旧 CLI npm 打包仍引用未发布的私有 workspace 包，后续启用 npm 渠道前还必须实现独立安装打包并验证；不能仅添加 token 后把该渠道视为可用。

打包审查校正了 H02 原型脚本的比较含义：H03 后 current baseline 本身已经包含 Cordis，当前 15% 相对指标只衡量额外 kernel fixture，不代表完整 Cordis 引入成本；报告字段为 `incrementalFixtureOverhead`，保留绝对体积预算及 Node 22/browser/sidecar/VSIX smoke。历史 H02 原始测量不改写。macOS 发布步骤改为幂等同步版本，重复设置同一版本不会再触发 `npm version` 错误。

本地 Rust 验证：仅更新 Cargo 版本和 lock 对应条目，Rust 源文件未变；`cargo test --locked` **30 passed**（采用与 CI 相同的 compile-only sidecar placeholders，不构成 DMG 验证）。额外执行 `cargo fmt --check` 发现 HEAD 已有 Rust 格式差异；未在此发布中批量重排无关源码，此项不记为通过。

独立安全审查修复了外部 command hook 的原始 JSON 被 Bash 展示包装遮蔽、嵌套 hook 丢失请求级取消信号的问题。command hook 保留 JSON stdin 与 `DEEPCODE_HOOK_*` 环境，完整包装命令通过 Bash 审批；MCP/外部 command hook 的决策输出若被 capture 或 spill 截断则明确拒绝，不能把不完整 JSON 当作放行。请求级取消继续传到嵌套 MCP/agent hook。快速上手入口也改为本次实际可用的 VSIX 与源码方式。

独立会话审查修复了取消时遗漏已提交消息、分批保存终态后崩溃导致消息漏恢复、重复 call ID 错借其他 turn 结果的问题。terminal save 在同一 writer 内合并完整事实并提交 checkpoint/snapshot；重复内容按出现次数保留、恢复重试不重复添加，悬空调用在新输入前补本轮 durable/unknown 结果。新增 core/server 回归覆盖取消发生在执行中或结果提交后、部分 item flush、重复消息和跨 turn ID 复用。

审查修复后的全仓验证：`pnpm test` **2006 passed / 23 skipped，167 files passed**，真实 SDK loopback smoke **2 passed**；`release:check` 和 kernel smoke 均通过，extension **54,943 B**、app-server **771,551 B**、VSIX **247,198 B**，均在既有预算内。独立 UI chat 完成 desktop **155 tests + 22 Chrome E2E** 与 VS Code **38 tests**。本次结构化结果见 [v0.5.0 验证记录](research/harness-v050-validation.json)，历史 H02/H03/H04 报告保留原始数值。

[PR #297](https://github.com/oratis/deepcode/pull/297) 首轮 Linux CI 发现 bwrap 的私有 tmpfs 根允许在 HOME/TMP 之外创建临时文件；该结果不代表已证明宿主文件逃逸。后续修复在所有 bind 完成后将根 mount 非递归设为只读，保留私有 HOME/TMP 子挂载可写。原三种隔离模式的拒绝断言和宿主文件未创建检查保持不变，另验证 HOME/TMP 均可正常读写；macOS 原生隔离 12/12 复验通过，最终 Linux 内核结果以 PR CI 为准。

## v0.5.1 发布后修复

v0.5.0 的 PR #297、main CI 和发布验证通过并发布后，下载正式 VSIX 的扩展 smoke 发现 `thread/rename` 被 stdio decoder 拒绝；此前直接调用 handler 的测试覆盖不到这一层。独立 agent 确认遗漏共七项：`runtime/capabilities`、`thread/list`、`thread/fork`、`thread/archive`、`thread/delete`、`thread/rename`、`session/snapshots`。这不是 journal 锁死或打包差异，源码 stdio 同样返回 parse_error。

v0.5.1 将 decoder 方法表改为 `Record<ProtocolMethod, true>` 的穷尽检查并使用 own-property 判断，新增方法若遗漏 wire 支持会在编译期失败；未知方法和原型属性名仍拒绝。回归覆盖真实 stdio 的七个接口、snapshot 内容、fork/archive/delete 后列表以及重命名。发布 gate 直接调用打包后的接口并检查重启后的标题，避免用 handler 单测代替真实传输验收。会话格式与迁移策略保持兼容，请使用 v0.5.1 或更新版本。原 v0.5.0 tag 和测量记录保留，修复通过独立 PR 审查及 CI 后发布。

v0.5.1 独立复核无 P1/P2；Node 22 本机全仓 **2017 passed / 23 skipped**、SDK smoke **2 passed**，lint/format/docs/build/release gate 均通过。扩展后的空 PATH 独立 bundle smoke 覆盖全部七项管理操作及重启恢复；最终 bundle 为 extension **54,943 B**、app-server **771,730 B**、VSIX **247,261 B**。记录见 [v0.5.1 验证结果](research/harness-v051-validation.json)。

## v0.5.2：补齐可安装发布产物（2026-11-17）

继 v0.5.1 协议修复后，对正式 Mac/CLI 包做独立 review 和实际运行验证：

- Mac Node 侧车使用独立的最小 JIT entitlement；主 app 的 entitlement 不作为子进程权限。真实签名包在空 PATH、隔离 HOME 下完成会话全生命周期及重启。
- Apple 公证、staple、严格签名和最终 Gatekeeper 均为发布必过项。跳过构建时，实际 app 的版本必须与发布配置相同；旧产物不能被误标新版。
- DMG 仅挂载和清理本次生成的临时卷，不卸载用户已有的 DeepCode 卷。更新 tar 在最终 app 签名并 staple 后重新生成、签名；缺少匹配的 updater 私钥时不发布自动更新 feed，也不更换已发布公钥。
- CLI `.tgz` 内含运行时、15 个 builtin skills、schema 和第三方许可证，无私有 workspace 安装依赖。SDK 仍是独立可选依赖；DMG 原生运行时不内置实验性 SDK。
- 常规 CI 和发布 validation 均验证真实 CLI tarball：仓库外离线安装、命令入口、skills、schema/profile、stdio 会话操作、重启和可选 SDK 发现；即使 npm registry 认证不可用，也在 GitHub Release 提供 `.tgz`。

本地 Node 22 / pnpm 9 验证：2,021 项全量测试通过、23 项环境性跳过，随后新增的旧 app 版本拒绝测试通过（总计 2,022）；SDK loopback 2 项、Rust 30 项通过。typecheck、lint、format、docs、VSIX release gate、CLI 独立安装 gate 通过。未修改 Rust 业务源码；此前记录的 Rust 全仓格式历史问题不在此次变更范围。

对已签名 v0.5.2 app 额外运行回环 fake DeepSeek 服务，验证真实 native 流、Write 显式审批、批准前无文件、取消待审批后迟到批准拒绝且无写入、取消 provider 流关闭连接，以及重启后 completed/interrupted/interrupted 三个回合与工具结果恢复。没有调用真实模型，没有使用用户会话或 provider 凭据。这项验收不包含真实云端模型、SDK 桌面引擎或 Bash 子进程取消。

凭据通过既有本机 Keychain 使用，没有导出到仓库、发行包或 GitHub。npm registry 认证和 DeepCode updater 私钥分别验证，不把 Apple 签名凭据视为其替代。本地证据见 [v0.5.2 验证记录](research/harness-v052-validation.json)；最终产物、公证 ID、校验值和线上下载复验记录在发布 PR 与 [v0.5.2 发布页](https://github.com/oratis/deepcode/releases/tag/v0.5.2)。

此版本不修改 journal 格式和迁移策略。回滚可重新安装前版客户端；旧会话继续遵守只读源文件及 dual-read/single-write 规则。

## v0.5.3：自动更新密钥迁移与完整发布（2026-11-18）

用户明确授权在原 updater 私钥无法找回时生成新的 DeepCode 专用密钥。Apple Developer ID PEM 和 CSR 只用于 macOS 签名，不用于 Tauri 更新签名。本次私钥保存在本机受限目录，仓库只提交新公钥；历史标签不改变，也没有关闭签名检查。**0.5.2 及更早用户必须从签名 DMG 手动安装 v0.5.3 一次**，之后才接受新密钥签名的自动更新。回滚旧客户端会恢复旧公钥，重新进入新版仍须手动迁移。

独立 review 另修复首次启用 feed 时暴露的 UI 时序：Tauri 的 Finished 仅表示下载完成，随后还会验签和安装。界面现在等待 downloadAndInstall 成功返回才允许重启；签名失败、安装失败和成功三个回归用例覆盖该边界。

发布验收必须包括：最终 app 签名及公证后重建更新 tar；以已提交公钥验证签名；旧公钥、篡改包与篡改签名均拒绝；解包后的 app 票据、Gatekeeper、内置 runtime 和会话恢复通过。清单固定版本 URL，并验证与实际上传资产的签名和版本相同。npm 使用已恢复的账号认证发布经过独立安装测试的同版 tarball。实际线上结果记录在本轮发布 PR 和 [v0.5.3 发布页](https://github.com/oratis/deepcode/releases/tag/v0.5.3)。

最终本地产物已通过新公钥验签、旧公钥拒绝、归档篡改拒绝、签名篡改拒绝；更新 tar 解包后 App 版本/内嵌公钥、签名、公证票据、Gatekeeper 和真实 native 审批/取消/恢复均通过。Mac App 与 DMG 均获 Apple Accepted。桌面端 158 项测试通过，其中新增 3 项更新就绪回归；另有实际脚本的 AppleDouble 归档回归，确保票据文件保留且不生成 `._` 条目。证据见 [v0.5.3 验证记录](research/harness-v053-validation.json)。

独立 agent 对最终发行资产的 10 项只读复验全部通过，并确认 DMG 内 app 与更新 tar 解包后的 app 逐文件哈希完全一致。

## H08：变更账本、后台工作与调度器防重（2026-12-26 至 12-27）

决策见 [ADR 0008](adr/0008-exact-change-records.md) 与 [ADR 0010](adr/0010-owned-background-work.md)，用法见 [变更账本](change-ledger.md) 和 [后台工作](background-work.md)。

H08 的四项验收证据：

| 验收项            | 状态                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------ |
| 冲突安全回滚      | 已实现。单次调用、若干轮、某一点之后的全部，都逐文件比较后才写；有冲突默认什么也不做 |
| 跨 turn shell     | 已实现（CLI、桌面端）。停止、权限变化、归档、回退和异常退出都会关闭；不跨进程重启    |
| 父子取消与预算    | 已实现。一轮结束时它的任务已经结束；子代理、任务和摘要共用这一轮的 token 预算        |
| 双 scheduler 防护 | 已实现。先登记再运行；中断的不自动重做；迟到一小时内补一次                           |

方案里的其他要求这样落实：终态一次（取消后不再改写任务状态），owner 准确（登记含进程启动时间和随机标记，只有主人能结束它），无孤儿进程（shell 旁有看护进程；停不下来时报告 `cleanup_incomplete`）。

同时修复了 0.6.1 的两个缺陷：命令前的 Git 检查点会在沙箱外运行仓库配置的程序；`deepcode ledger rollback` 找不到新会话的快照。

桌面端的回退随后完成：协议方法 `rewind/plan|apply|undo`，以及每条消息上的“回退”按钮和 `/rewind`。决策见 [ADR 0009](adr/0009-desktop-rewind.md)。VS Code 里没有入口。

## H07：MCP、技能与 hook（2026-12-27）

决策见 [ADR 0011](adr/0011-session-mcp-connections.md)，用法见 [MCP 服务器](mcp.md)。

| 验收项                        | 状态与证据                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| connect / reconnect / dispose | 已实现。真实进程测试：跨轮保持、断线后重连且不重做调用、归档与退出后进程组不残留（`mcp/connections.test.ts`、`session-mcp.test.ts`） |
| 同名优先级                    | 已写明并有测试：设置优先于插件、插件之间次序固定、技能与命令各自的先后                                                               |
| hook 取消                     | 已有实现，补了测试：停止后 hook 及其启动的程序不再写文件；提示不再误称“超时”                                                         |
| MCP serve                     | 已有实现，补了测试：对方取消调用后命令与其后代不再写文件                                                                             |
| 扩展禁用清理                  | 已实现。关闭插件后，下一轮开始前结束它带来的服务器                                                                                   |

H07 依赖 H06，方案原定以领域插件承载这些管理器。H05/H06 尚未推进，所以本次先以普通类实现，边界与生命周期已经按会话划分；改成 Cordis 插件时只换承载方式。memory、输出样式、斜杠命令和 `/combo` 沿用现有加载器，没有改动行为。

## H05：运行中插话、上下文检查点与请求记录（2026-12-27）

决策见 [ADR 0012](adr/0012-steering-and-pruning.md) 与 [ADR 0013](adr/0013-request-record.md)，用法见 [长回合与长对话](conversations.md)。

| 验收项                 | 状态与证据                                                                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| inbox                  | 已实现，CLI、app-server 与桌面端共用一套。未读的消息不丢：停止、步数用尽、预算用完各有测试（`runtime/steering.test.ts`、`apps/server/src/steering.test.ts`） |
| 压缩前后 timeline 完整 | 已实现。摘要与移出都只追加记录，原文保留；重放得到与当时相同的历史（`compaction/prune.test.ts`、`runtime-executor.test.ts`）                                 |
| 剪枝                   | 已实现。先移出旧输出，不够再写摘要；工具调用与结果的配对不变                                                                                                 |
| 重复、超时、中断       | 沿用已有实现；用户插话后重复调用护栏重新计数                                                                                                                 |
| request snapshot       | 已实现于 native 主对话。重建结果与 provider 收到的逐项相同，含移出、摘要、换模型之后（`sessions/requests.test.ts`）；`deepcode requests` 可查看              |
| step/turn 终态         | 已实现。每步有结束原因与用量，失败和停止也有；有回答时与回答同一次提交                                                                                       |
| registry + native-loop | 已实现，见 H06                                                                                                                                               |

## H09：三个入口共用一份组装（2026-12-27）

决策与差异清单见 [ADR 0014](adr/0014-one-composition.md)。

| 验收项             | 状态与证据                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| 相同场景两入口一致 | 已实现。同一假模型服务器接三条路径，请求体相同，只多一句审查说明（`apps/cli/src/entry-points.test.ts`） |
| flags              | `--no-plugins`、`--disallowedTools`、`--append-system-prompt`、`DEEPCODE_EFFORT_LEVEL` 各有测试         |
| JSONL 与 exit code | `text`、`json`、`stream-json` 与退出码 0、4、5、6 有基准                                                |
| slash              | 会话测试沿用；命令本身没有改动                                                                          |
| 共用 profile       | 已实现。启动配置层由 `loadWorkspaceConfig` 给出，命令行标志只能收紧                                     |
| 启动失败与关闭     | 已实现。失败时按相反次序收尾并抛出原错误，不留 MCP 进程（`runtime/compose.test.ts`）                    |
| core facade 收缩   | 已在 H14 完成                                                                                           |

顺带发现：提醒与自定义子代理以变量名动态导入，不在任何发布包里。已改为普通导入，并由 `scripts/bundled-imports.test.ts` 防止再次发生。

## H06：模型、服务商与引擎登记（2026-12-27）

决策见 [ADR 0015](adr/0015-providers-and-engines.md)，用法见 [多模型](multi-model.md#自己的服务商)。

| 验收项                    | 状态与证据                                                                                                                              |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| DeepSeek/Kimi/GLM fixture | 沿用原有请求与续接测试，全部改为经目录取参数                                                                                            |
| 自己的服务商              | 已实现。所属、上限、密钥隔离、本机免密钥、HTTPS、请求字段各有测试（`providers/configured.test.ts`）；桌面端添加、选用、移除有端到端测试 |
| 引擎登记                  | 已实现。`NATIVE_ENGINE` 与 Claude SDK 引擎走同一路径；点名不存在的引擎会报错                                                            |
| SDK 会话与限权桥回归      | 原有测试通过；真实 SDK 进程的 smoke 由 CI 执行                                                                                          |
| 内置工具改为注册插件      | 决定不做成内核插件，理由见 ADR 0015；`ToolRegistry` 已是登记制                                                                          |
| 真实模型的 opt-in smoke   | 未做，需要用户的密钥和少量费用                                                                                                          |

## H10：网页端与多客户端协议（2026-12-27）

决策见 [ADR 0016](adr/0016-web-host.md)，用法见 [DeepCode in a browser](web.md)。

| 验收项             | 状态与证据                                                                                               |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| auth Web           | 已实现。错误令牌、其他网站、伪造主机名、超大请求和越权路径均被拒绝（`apps/server/src/web-host.test.ts`） |
| cursor / reconnect | 已实现。断线后事件不重不漏；日志放不下时明确告知并从运行中的回合重新开始                                 |
| backpressure       | 已实现。不读数据的窗口不影响别人，也不妨碍宿主退出                                                       |
| approval owner     | 已实现。只有所有者能作答，其他窗口需明确接管；所有者离线后由下一个作答者接手                             |
| client SDK         | `ProtocolClient` + `WebConnection`，浏览器与 Node 共用；带类型的 SDK 见 H11                              |
| generic fallback   | 已实现。未知条目与事件按原样显示                                                                         |
| 浏览器 E2E         | 五个场景，经真实宿主运行（`apps/desktop/e2e/web-host.spec.ts`）；npm 包检查会启动安装后的 `deepcode web` |
| 共享 UI slots      | 未做，理由见 ADR 0016                                                                                    |

## H11：编辑器、SDK 与 ACP（2026-12-27）

### ACP

决策见 [ADR 0017](adr/0017-agent-client-protocol.md)，用法见 [DeepCode inside your editor](acp.md)。

| 验收项          | 状态与证据                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| 版本握手        | 已实现。无论客户端要求什么版本都回 1；`initialize` 之前的请求被拒绝                                             |
| 权限无损映射    | 已实现。八种答复里只有选中我们给出的“允许”才放行（`apps/server/src/acp.test.ts`）                               |
| cancel 无损映射 | 已实现。回合开始之前、审批等待期间与关闭会话时取消，都以 `cancelled` 结束，迟到的同意无效                       |
| 能力映射        | 对照表见 ADR；没有对应能力的请求返回错误                                                                        |
| 端到端          | `apps/cli/src/acp-cmd.test.ts` 用真实运行时、真实 MCP 进程和本地假模型；npm 包检查会启动安装后的 `deepcode acp` |
| 真实编辑器      | 未做。配置格式取自 Zed 与 JetBrains 的文档，没有在编辑器里实际运行过                                            |

### 客户端 SDK

决策见 [ADR 0018](adr/0018-client-sdk.md)，用法见 [DeepCode in your own program](sdk.md)。

| 验收项                 | 状态与证据                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 带类型的协议           | 已实现。方法、参数与结果只在 `packages/protocol/src/methods.ts` 声明，所有客户端由它取得类型                                   |
| 顺带发现的问题         | 会话在别处被删除后，VS Code 与 LSP 会因空结果出错，现在改为新开一个；回合出错结束后，`turn/steer` 仍答“已接收”，现在答“太晚了” |
| 限权与取消             | 已实现。没有回调、回调返回别的值或抛错都不会放行（`apps/server/src/sdk.test.ts`）                                              |
| 启动 canonical profile | 已实现。SDK 以 `--profile sdk` 启动同包的 `deepcode app-server`                                                                |
| 安装 smoke             | npm 包检查在干净目录里安装，对一个 TypeScript 程序做类型检查并运行它                                                           |
| 端到端                 | `apps/cli/src/sdk.test.ts` 用真实服务进程和本地假模型                                                                          |

### 编辑器的取消与恢复

| 验收项             | 状态与证据                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ |
| 取消               | 已有。停止后等后端的终态事件；断线后结果标为未知，不自动重发（`apps/vscode/src/chat-panel.test.ts`）               |
| 恢复               | 已实现。重载窗口后显示并继续上次的会话；可列出并打开同一文件夹里来自其他客户端的会话。打开时只读，发送消息时才接手 |
| “总是允许”         | 已修复。原来没有把规则带回去，只放行一次；规则显示不全时不提供这个选项                                             |
| 无系统 Node 的安装 | 未做。需要打好的 Mac 安装包，归入 H13 的发布演练                                                                   |
| 真实 VS Code 窗口  | 未做。面板的 HTML 在 Chromium 里检查，扩展宿主由单元测试覆盖                                                       |

## H12：插件（2026-12-27）

决策见 [ADR 0019](adr/0019-plugin-installation.md)、[ADR 0020](adr/0020-plugin-tools.md)，用法见 [Plugins](plugins.md)。

| 验收项                 | 状态与证据                                                                                                                              |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 安装、升级、回退、移除 | 已实现。暂存、核对、整目录替换、保留上一版本；在两个中断点上检查了留下的状态（`plugins/install.test.ts`）                               |
| 权限差异可见           | 已实现。能力由文件推出，升级只列出变化；终端之外不加 `--yes` 不安装（`plugins-cmd.test.ts`）                                            |
| 恶意输入               | 路径穿越、符号链接、特殊文件、大小写重名、npm 脚本、Git 选项注入、伪造的输出行各有测试；克隆与 registry 用本机的真实 Git 与 npm 跑过    |
| 声明的权限强制执行     | 已实现。程序发出清单以外的请求会被拒绝（`runtime/subprocess.test.ts`）                                                                  |
| 加载失败可见           | 已实现。原来“已就绪”在加载之前发出，失败没有提示                                                                                        |
| 插件带的工具           | 已实现。隔离进程执行，与内置工具同一执行服务；取消、崩溃、并发、越权请求各有测试（`runtime/program.test.ts`）                           |
| 作者工具与样例         | 已实现 `plugins new`、`plugins test`、类型 `@oratis/deepcode/plugin`；样例三种：技能与命令、隔离工具、时间线卡片（`examples/plugins/`） |
| 桌面端安装             | 已实现。先看再装、更新、回退、卸载、重新批准改过的文件；取消会停止下载（`plugin-requests.test.ts`、`e2e/plugins.spec.ts`）              |
| 真实使用               | 未做。没有用真实模型调用过插件工具，也没有在打好的 Mac 应用里装过插件                                                                   |

## H13：性能与发布（2026-12-28）

决策见 [ADR 0027](adr/0027-compact-journal.md)，步骤见 [Releasing](RELEASING.md)，用法见 [Check your sessions](conversations.md#check-your-sessions)。

| 验收项                  | 状态与证据                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 许可证与物料清单        | 已实现。按打包器实际放进去的内容列出，含 Rust crate 与 Node.js；缺许可证文本或出现未列入的许可证时构建失败（`scripts/third-party.test.ts`、`scripts/release-gate.mjs`）                     |
| 性能基线                | 已实现 `pnpm measure:runtime`：启动、一轮、一次工具调用、内存、120 轮的长会话                                                                                                               |
| 长会话                  | 已修正（0.6.1 也有）。原来每轮代价随长度增长，20 轮占 539 MB；现在 120 轮占 237 MB，最后 20 轮与最初 20 轮用时相当。收拾日志的保护逐一破坏过，测试都能发现（`sessions/compaction.test.ts`） |
| 升降级演练              | 已实现 `pnpm rehearse:upgrade`。v0.4.0、v0.5.0、v0.5.1、v0.6.0、v0.6.1 都用真实代码跑过，CI 跑 v0.6.1 与 v0.4.0。v0.3.0 没有跑通：它在演练的环境里找不到密钥，没有继续查                    |
| 迁移检查                | 已实现 `deepcode sessions`：检查、预演、导入、读回比较；损坏的中段、未来版本、旧 SDK 会话明确拒绝，且不留下半个导入（`sessions/inspect.test.ts`、`sessions-cmd.test.ts`）                   |
| 坏会话不影响其他        | 已修正。原来一份日志损坏，整个列表都读不出                                                                                                                                                  |
| kernel 额外开销         | 上限仍是 15%。改为最多三组、每组 11 对，避免一次抖动误报                                                                                                                                    |
| release profile、canary | 不做两套 runtime 并存的灰度：旧的执行路径已在 H09 合并，没有可以并行的第二套。改用升降级演练保证可以退回                                                                                    |
| 真实模型任务            | 未做，需要用户的密钥与费用                                                                                                                                                                  |
| 打好的 Mac 安装包       | 已在本机构建并操作过，见“实机走查”；没有用正式证书签名和公证。许可证文件与无系统 Node 的检查已写进 `scripts/verify-mac-runtime.mjs`，在发布流程里执行                                       |

## H14：清理与结案（2026-12-28）

决策见 [ADR 0028](adr/0028-one-path.md)，给改代码的人的说明见 [`@deepcode/core`](core-api.md)。

| 验收项             | 状态与证据                                                                                                                                                     |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 禁止导入扫描       | 已实现。`scripts/check-architecture.mjs` 是 `pnpm lint` 的一部分，提交前与 CI 都执行；每条规则都有一个会让它失败的测试（`scripts/check-architecture.test.ts`） |
| 重复的组装与执行器 | 已删除。组装只在 `runtime/compose.ts`，工具只由 `runtime/tool-execution.ts` 调用，后者由检查按类型保证                                                         |
| 旧路径零生产调用   | 已实现。只有测试在用的旧函数删去，core 的导出从 648 个名字减到约 220 个                                                                                        |
| 只读 adapter 保留  | 保留。0.4.x、桌面端旧格式与 `canonical-v1` 仍可读取和导入；旧格式的写入代码移到测试里。桌面端 Rust 里的改名、归档、删除也已去掉                                |
| 矩阵签收           | 见下面两张表。没有证据的写明“未做”                                                                                                                             |
| 用户文档           | 已更新。改正两个写在文档里却不起作用的环境变量，以及 `apiKeyHelper` 的说明；`pnpm docs:check` 现在检查文档之间的每个链接与标题                                 |
| 观察期             | 未到。方案要求发布后观察两个正式版本，再删除旧格式的读取。目前没有删除计划                                                                                     |

### 每个工作包：PR、证据与没有做的部分

证据所在的测试与命令见各工作包自己的一节。所有 PR 依次叠放，按顺序以 merge commit 合并到 main；要退回其中一个，还原它的那次合并。

| 工作包  | PR                                                                                                                                                                                                                 | 没有做的部分与原因                                            |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| H00–H04 | [#297](https://github.com/oratis/deepcode/pull/297)，已随 v0.5.0 发布                                                                                                                                              | —                                                             |
| H05     | [#312](https://github.com/oratis/deepcode/pull/312)、[#313](https://github.com/oratis/deepcode/pull/313)                                                                                                           | Claude SDK 引擎的请求不能重建：它的会话是私有的               |
| H06     | [#315](https://github.com/oratis/deepcode/pull/315)                                                                                                                                                                | 内置工具不做成内核插件（ADR 0015）；真实模型没有实测          |
| H07     | [#311](https://github.com/oratis/deepcode/pull/311)                                                                                                                                                                | 不以 Cordis 插件承载 MCP、技能与 hook；它们是普通类，边界相同 |
| H08     | [#309](https://github.com/oratis/deepcode/pull/309)、[#310](https://github.com/oratis/deepcode/pull/310)                                                                                                           | VS Code 不跨轮保留 shell，也没有回退入口                      |
| H09     | [#314](https://github.com/oratis/deepcode/pull/314)                                                                                                                                                                | —                                                             |
| H10     | [#316](https://github.com/oratis/deepcode/pull/316)                                                                                                                                                                | 共享 UI 插槽（ADR 0016）                                      |
| H11     | [#317](https://github.com/oratis/deepcode/pull/317)、[#318](https://github.com/oratis/deepcode/pull/318)、[#319](https://github.com/oratis/deepcode/pull/319)                                                      | 没有在真实的 Zed、JetBrains 窗口里运行过                      |
| H12     | [#320](https://github.com/oratis/deepcode/pull/320)、[#321](https://github.com/oratis/deepcode/pull/321)、[#322](https://github.com/oratis/deepcode/pull/322)、[#323](https://github.com/oratis/deepcode/pull/323) | 界面插槽只有卡片；没有插件市场                                |
| H13     | [#330](https://github.com/oratis/deepcode/pull/330)                                                                                                                                                                | 真实模型任务；不做两套 runtime 并存的灰度                     |
| H14     | [#331](https://github.com/oratis/deepcode/pull/331)                                                                                                                                                                | 两个版本的观察期                                              |

借鉴方案的四期在 [#303](https://github.com/oratis/deepcode/pull/303)–[#308](https://github.com/oratis/deepcode/pull/308)、[#324](https://github.com/oratis/deepcode/pull/324)–[#329](https://github.com/oratis/deepcode/pull/329)，方案见 [Orca 与 Mira 借鉴方案](ORCA_MIRA_ADOPTION_PLAN.md)，状态见“多代理协作”一节。

### 方案第 10 节的验收矩阵

路径省略 `packages/core/src/`。

| 边界      | 主要证据                                                                                                                                                                 | 缺口                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- |
| 插件图    | `packages/kernel/src/index.test.ts`、`runtime/bootstrap.test.ts`                                                                                                         | —                                        |
| 安全      | `runtime/tool-execution.test.ts`、`runtime/tool-runner.test.ts`、`sandbox/attacks.test.ts`、`plugins/runtime/subprocess.test.ts`、`apps/server/src/web-approver.test.ts` | —                                        |
| 文件/进程 | `runtime/tool-runner.test.ts`（硬链接、审批后换掉路径）、`runtime/lifecycle-regressions.test.ts`、`runtime/owned-work.test.ts`                                           | —                                        |
| 上下文    | `sessions/requests.test.ts`、`compaction/prune.test.ts`、`runtime/steering.test.ts`                                                                                      | 用真实模型跑长任务                       |
| 会话      | `sessions/journal.test.ts`、`runtime/journal-boundary.test.ts`、`sessions/compaction.test.ts`、`pnpm rehearse:upgrade`                                                   | 磁盘写满只以注入的错误验证，没有真的写满 |
| 任务      | `runtime/owned-work.test.ts`、`tasks/manager.test.ts`、`cron/index.test.ts`、`apps/server/src/session-jobs.test.ts`                                                      | —                                        |
| 客户端    | `apps/cli/src/entry-points.test.ts`、`apps/desktop/e2e/web-host.spec.ts`、`apps/vscode/src/chat-panel.test.ts`                                                           | Zed、JetBrains 与手机经隧道              |
| 生态      | `plugins/install.test.ts`、`plugins/runtime/program.test.ts`、`apps/desktop/e2e/plugins.spec.ts`                                                                         | —                                        |
| 分发      | `pnpm release:check`、CLI 的 `package:check`、`scripts/verify-mac-runtime.mjs`                                                                                           | 没有正式签名与公证                       |

### 方案第 11 节的完成定义

| 要求                                       | 结论                                                                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| 所有入口同一 bootstrap/profile             | 成立                                                                                                                 |
| 所有领域完成插件迁移                       | **没有照做。** 模型、服务商、引擎、工具、MCP 都是登记制，但不是 Cordis 插件；理由见 ADR 0015。用户看到的能力没有差别 |
| 一个工具执行实现，重复的已删除             | 成立，由检查保证                                                                                                     |
| 一份 durable journal，演练通过，旧数据保留 | 成立                                                                                                                 |
| 各客户端符合各自矩阵，插件从编写到卸载闭环 | 成立；VS Code 与 Mac 应用另有实机走查。Zed、JetBrains 与手机经隧道未验收                                             |
| 限制、性能、许可、文档与质量门             | 成立；真实模型未验收                                                                                                 |

### 写了一半、从未接通的功能

已按推荐处理，理由见 [ADR 0028 的补充](adr/0028-one-path.md#补充写了一半的功能)。

| 功能                                 | 结果                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| 状态栏命令（`statusLine`）           | 已接到 CLI（`harness/statusline.test.ts`、`apps/cli/src/repl-session.test.ts`）               |
| 触发器说明与检查                     | 已接到 `deepcode cron list`、`CronList` 与调度器（`cron/index.test.ts`、`scheduler.test.ts`） |
| 看图、插件市场、`packages/shared-ui` | 已删去                                                                                        |

### 实机走查（2026-12-27）

用本地的假模型，在独立的用户目录里，对真实的应用操作了一遍（[#332](https://github.com/oratis/deepcode/pull/332)）。修正后重新打包，主要几处在成品里又确认了一次；选文件的起始位置只有自动测试。

| 对象                       | 结果                                                                                                                                                                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VS Code 1.151              | **对话面板从来打不开**，已发布的 0.4.0 与 0.6.1 也一样：清单没有声明它是网页视图。修正后，对话、审批、停止、切走再回来、重开窗口后继续都正常，退出后没有残留进程                                                             |
| 打包的 Mac 应用            | 对话、审批、改动、停止、设置、重启后继续、后台任务都正常，退出后没有残留进程。查出并修正五处：用别的服务商也要求 DeepSeek 密钥；设置页被右侧面板挤没；停止后已写出的文字在重开后丢失；选文件从“文稿”开始；输入框有两圈焦点框 |
| 真实模型                   | 未做，需要用户的密钥与费用                                                                                                                                                                                                   |
| Zed、JetBrains、手机经隧道 | 未做，这台电脑上没有                                                                                                                                                                                                         |

## 多代理协作（借鉴方案第 3 期，2026-12-27）

### 会话之间的消息

决策见 [ADR 0021](adr/0021-messages-between-sessions.md)，用法见 [Messages between sessions](session-messages.md)。

| 验收项           | 状态与证据                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------- |
| 大小、条数与跳数 | 已实现。每条 8,000 字符，一轮 10 条，同一句话引出 20 条、3 跳（`apps/server/src/session-messages.test.ts`）     |
| 重复与互等       | 已实现。同样的话不发第二次，没发出去的可以重发；会成环的等待被拒绝                                              |
| 不越权           | 已实现。开始的一轮按 `default` 运行；客户端不能冒充；消息里的文件引用不展开；子代理没有这两个工具               |
| 停止与关闭       | 已实现。停止发送者撤回等待中的消息；关闭程序后没有一轮还在运行                                                  |
| 不死锁           | 已实现。等待时让出名额，同时运行数为 1 时也能问答                                                               |
| 完整链路         | `session-messages.run.test.ts` 用真实设置、会话存储和本地假模型走完审批、发送、回答；浏览器测试覆盖桌面端和网页 |
| 真实模型         | 未做                                                                                                            |

### 同一任务做几遍

决策见 [ADR 0022](adr/0022-attempts.md)，用法见 [Several attempts at one task](attempts.md)。

| 验收项             | 状态与证据                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| 互不干扰、同一起点 | 已实现。每次尝试一个工作区，全部从同一个提交开始；用户自己的文件夹不变（`apps/server/src/attempts.test.ts`，真实 Git） |
| 比较               | 已实现。状态、用时、花费、最后一条消息、每个文件的改动；没有模型打分（`apps/desktop/e2e/attempts.spec.ts`）            |
| 留下一个           | 已实现。其余的先停止、提交到自己的分支，再归档；分支和会话保留。存不下来的原样留着并说明原因                           |
| 中断               | 已实现。建到一半失败时一个不留；初始化期间关闭程序后不会自动开始，界面显示“未开始”                                     |
| 真实模型           | 未做                                                                                                                   |

### 目标

决策见 [ADR 0023](adr/0023-goals.md)，用法见 [Goals](goals.md)。

| 验收项             | 状态与证据                                                                                            |
| ------------------ | ----------------------------------------------------------------------------------------------------- |
| 先确认，再运行     | 已实现。没有规格、预算或权限模式就不开始；代理在只读的一轮里提案（`apps/server/src/goals.test.ts`）   |
| 预算               | 已实现。所有轮合计，子代理也算；最多多出一次请求（`goals.run.test.ts`，真实运行时与本地假模型）       |
| 会停下来           | 已实现。用户停止、出错、预算、空转、关闭程序各有测试，包括在一轮刚开始时停止                          |
| 不越权             | 已实现。权限模式、规则、批准与普通的一轮相同；客户端不能冒充；说明里的文件引用不展开                  |
| 由用户判断是否达成 | 已实现。报告要逐条给出证据，用户同意后才算达成（`apps/desktop/e2e/goals.spec.ts`）                    |
| 计划模式的规则     | 已修正。`deny` 与 `ask` 规则原来对只读工具无效（`packages/core/src/harness/tool-dispatcher.test.ts`） |
| 真实模型           | 未做                                                                                                  |

### 终端与页面预览

决策见 [ADR 0025](adr/0025-terminal-and-preview.md)，用法见 [A development server](background-work.md#a-development-server)。

| 验收项           | 状态与证据                                                                                                            |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| 开发服务器的地址 | 已实现。从后台命令的输出里认出，只认本机，命令结束就消失（`packages/core/src/shell/address.test.ts`、`jobs.spec.ts`） |
| 在终端中打开     | 已实现。只接受文件夹（`apps/desktop/src-tauri/src/terminal.rs`）；没有在打包后的应用里点过                            |
| 应用内的终端面板 | 暂缓。需要引入终端模拟器组件，等用户决定                                                                              |
| 应用内嵌页面     | 不做，理由见 ADR                                                                                                      |

### 手机审批

决策见 [ADR 0026](adr/0026-remote-approval.md)，用法见 [From your phone](web.md#from-your-phone)。

| 验收项             | 状态与证据                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 先有鉴权设计       | 已完成。威胁、对策与剩下的风险都写在 ADR 里                                                                                                |
| 不把协议暴露到网络 | 已实现。只监听 `127.0.0.1`；`Host`、`Origin`、转发头、启动令牌各有攻击测试（`apps/server/src/web-host.test.ts`）                           |
| 权限最小           | 已实现。对协议的每个方法都检查过，只有六个放行；没有“始终允许”，不能批准付款（`web-approver.test.ts`）                                     |
| 配对与收回         | 已实现。码只能用一次、会过期、并发时只放进一台；移除后 3 秒内断开；文件损坏时谁也进不来（`web-devices.test.ts`）                           |
| 显示权限模式       | 已实现。每个审批带着当时的模式，网页和手机上都显示                                                                                         |
| 完整链路           | `apps/cli/src/web-cmd.test.ts` 用真实运行时与本地假模型走完配对、批准、移除；`apps/desktop/e2e/web-host.spec.ts` 在 375 像素宽的页面上走过 |
| 二维码             | 十种尺寸都用 macOS 的识别器读回过，测试固定了结果（`apps/cli/src/qr.test.ts`）                                                             |
| 真实手机与真实隧道 | 未做。用本机 HTTPS 代理和外部域名试过                                                                                                      |

### 后台任务

决策见 [ADR 0024](adr/0024-background-jobs.md)，用法见 [Work in the background](background-work.md#see-what-is-running)。

| 验收项            | 状态与证据                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 后台命令有主人    | 已实现。原来停止、删除会话、退出之后都还在跑；现在归会话，没有界面的宿主归这一轮（`packages/core/src/runtime/owned-work.test.ts`）                                |
| 结束的是全部      | 已实现。整个进程组，含命令留下的程序；DeepCode 被杀死时也结束（`packages/core/src/shell/command.test.ts`）                                                        |
| 沙箱              | 已实现。与前台命令同一条路径；看护用的前缀不参与 `excludedCommands` 判断（`sandbox/attacks.test.ts`），Linux 上的真实 bwrap（`bwrap-integration.test.ts`）        |
| 看得见、停得下    | 已实现。桌面端列出所有会话的 shell、命令、子代理及输出，逐个停止；子代理被停后代理继续（`apps/server/src/session-jobs.test.ts`、`apps/desktop/e2e/jobs.spec.ts`） |
| 打包后的 Mac 应用 | 未做                                                                                                                                                              |
