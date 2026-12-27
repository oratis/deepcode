# ADR 0018：npm 包自带的带类型客户端 SDK

- 日期：2026-12-27
- 状态：**Accepted，已实施**
- 方案：[Harness 改造方案](../HARNESS_TRANSFORMATION_PLAN.md) H11
- 依赖：[ADR 0014](0014-one-composition.md) 的统一组装，[ADR 0016](0016-web-host.md) 的 `ProtocolClient` 与 `WebConnection`
- 代码：`packages/protocol/src/methods.ts`、`apps/server/src/sdk.ts`、`apps/cli/scripts/package.mjs`
- 用户文档：[DeepCode in your own program](../sdk.md)

## 背景

别的程序要用 DeepCode，过去只能跑 `deepcode -p` 解析输出，或自己实现 app-server 协议。协议客户端 `ProtocolClient` 已经有了，但每次调用的返回类型由调用者自己写在尖括号里，写错了编译器不会发现；包也没有对外的入口。

## 决策

1. **方法、参数和结果只在一处声明。** `ProtocolMethods` 是方法名到参数与结果的映射，`ProtocolMethod` 由它推出。桌面、网页、VS Code、LSP、ACP 和 SDK 都经它取得类型，不再自己写返回类型。
2. **SDK 是现有协议上的一层薄封装。** 三个概念：`DeepCode`（一个服务端）、`Session`（线程）、`Turn`（回合：可迭代的事件，加一个结果）。其余能力经 `client.request` 使用，不为每个方法再包一层。
3. **没有人回答就是拒绝。** 不传 `approve` 时一律 `deny`；回调返回三个词以外的值按拒绝处理；回调抛错则停止回合，把错误交还调用者。SDK 不提供“全部允许”的开关，要放宽权限就写进设置或选择模式，仍走同一份策略。
4. **服务端是独立进程。** SDK 启动同一个包里的 `deepcode app-server --profile sdk`。调用者的进程崩溃时输入流关闭，回合随之停止；代理的内存与依赖不进入调用者的进程。
5. **SDK 与 CLI 同包发布，版本一致。** 类型声明随包提供，不引用未发布的工作区包。连接时仍核对协议版本，因为 `connection` 可以指向别的服务端。
6. **`Turn` 保留它的全部事件。** 先等结果再迭代，或多处同时迭代，看到的内容都一样。代价是一个回合的事件留在内存里，直到调用者放手。

## 备选

| 选项                         | 不选的原因                                               |
| ---------------------------- | -------------------------------------------------------- |
| 单独发布一个 SDK 包          | 多一个 npm 名称、发布流程和两边版本不匹配的可能          |
| 在调用者的进程里直接跑运行时 | 沙箱、进程组清理和插件崩溃都会影响调用者；取消也更难保证 |
| 从 JSON Schema 生成类型      | 协议目前没有 schema，为此引入生成步骤不划算              |
| 默认允许工作区内的编辑       | 程序无人看守，默认应最严；需要时一个 `mode` 就够         |

## 迁移与回滚

- `ProtocolClient.request<T>(…)` 改为按方法推出类型。它是仓库内部接口，所有调用处已一并修改，线上协议没有变化。
- npm 包新增 `exports`。原来能导入的路径仍可导入。
- 要退回：还原本次提交。会话与设置不受影响。
