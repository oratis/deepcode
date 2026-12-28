# 多模型与可选 Claude Agent SDK 引擎

DeepCode 默认使用原生引擎。此分支新增 Kimi、GLM 的 OpenAI Chat Completions 适配，并提供显式启用的 Claude Agent SDK 实验引擎。预设是 `kimi-k2.5`、`glm-4.7`；真实厂商验收尚未完成。架构决定和验收范围见 [ADR 0002](adr/0002-multi-model-agent-engine.md)。

## DeepSeek

按[官方文档](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)（2026-12-25 读取），API 只剩两个模型。旧名字已停用，DeepCode 继续接受它们，并在请求时换成对应的模型：

| DeepCode 里的名字                        | 实际请求的模型    | 思考 |
| ---------------------------------------- | ----------------- | ---- |
| `deepseek-chat`（默认）                  | `deepseek-flash`  | 关   |
| `deepseek-flash`                         | `deepseek-flash`  | 开   |
| `deepseek-v4-pro`                        | `deepseek-v4-pro` | 开   |
| `deepseek-reasoner`、`deepseek-v4-flash` | `deepseek-flash`  | 开   |

- 换名和思考开关只用于 `api.deepseek.com`。配置了其他 `baseURL` 时，请求里的模型名不变，也不加任何字段。
- 开启思考时，`effort` 决定思考强度和输出上限（思考也算输出）：`low` 是 low 和 16,384，`medium` 是 high 和 32,768，`high`、`xhigh` 是 high 和 65,536，`max` 是 max 和 131,072。
- API 要求带工具的请求把之前的思考全部传回，缺了会返回 400。DeepCode 会传回；从别的模型切换过来的回答没有思考，传空字符串。
- 上下文仍按 128,000 预算压缩，因为每次请求都要为整个上下文付费。API 最多支持 100 万，可用 `providers.deepseek.contextWindow` 调高。
- 费用估算按官方人民币价格，工作日北京时间 9–12 点和 14–18 点按两倍计。程序不知道中国法定节假日，那几天会估高。

以上行为依据官方文档实现，并用本地模拟服务测试；真实接口的验证命令是 `DEEPCODE_LIVE_TESTS=1 pnpm --filter @deepcode/core test live`，会产生少量费用。

## 原生引擎配置

密钥可以存在本机，也可以放在后端进程的环境变量里，不写进项目配置。桌面端在 Settings → Models 按 provider 保存，写入 `~/.deepcode/credentials.json`（仅当前用户可读）：

```json
{ "providers": { "kimi": { "apiKey": "<your-kimi-api-key>" } } }
```

环境变量优先于已存的密钥，适合 CLI：

```bash
export MOONSHOT_API_KEY="<your-kimi-api-key>"
export GLM_API_KEY="<your-glm-api-key>"
deepcode --model kimi-k2.5
deepcode --model glm-4.7 -p "概括这个项目" --mode plan
```

`/model kimi-k2.5`、`/model glm-4.7` 支持在原生会话内切换。DeepSeek 继续支持 `DEEPSEEK_API_KEY`、`DEEPSEEK_AUTH_TOKEN` 和既有 Keychain/凭证文件。DeepSeek 的解析优先级为成功的 `apiKeyHelper` → 环境变量 → 已存凭证；Kimi/GLM 只读各自的环境变量和 `providers` 下各自的密钥，不会读取 DeepSeek 的 helper、密钥或地址。缺少对应密钥时明确失败。

在用户 `~/.deepcode/settings.json` 中设置默认项，或使用 `deepcode --settings /absolute/path/settings.json`：

```json
{
  "engine": "native",
  "provider": "kimi",
  "model": "kimi-k2.5",
  "providers": {
    "kimi": {
      "apiKeyEnv": "MOONSHOT_API_KEY",
      "baseURL": "https://api.moonshot.cn/v1"
    },
    "glm": {
      "apiKeyEnv": "GLM_API_KEY",
      "baseURL": "https://open.bigmodel.cn/api/paas/v4"
    }
  }
}
```

已知 `kimi-`/`glm-`/`deepseek-` 前缀选择相应 provider；其他自定义模型 ID 使用 `provider` 指定的适配器。`providers.<id>.model` 是该 provider 的默认模型，顶层 `model` 优先。自定义 profile 可提供正整数 `contextWindow` 与 `maxOutput`；未知模型上下文按保守的 32,000 预算处理，输出按 8,192 限制，均不是厂商能力声明。

本次预设对 Kimi 的输出最多使用 16,384 tokens、GLM 最多 32,768 tokens，是应用的保守限制。`effort` 控制输出预算，不宣称等同于厂商推理强度。Kimi/GLM 不发送 DeepSeek 的 temperature。未知价格显示“不可估算”；费用以厂商账单为准。

不同区域、国际端点或 Coding Plan 必须显式配置该产品对应的 URL 和密钥环境变量名，不能混用套餐凭证。OpenAI 与 Anthropic 端点分别配置，不自动改写 URL。端点须 HTTPS；仅本机 loopback 测试可 HTTP。不可信项目的 `engine/provider/providers/model/baseURL` 会被 trust gate 移除，保留用户级配置。

桌面、VS Code/LSP 的 app-server 使用同一后端 resolver。桌面模型菜单、上下文比例与后端使用同一份目录，包括 `providers` 里的覆盖值；也允许用 `/model` 输入其他 ID。从访达启动的桌面应用通常没有 shell 的环境变量，请用 Settings → Models。密钥交给 Rust 后端写入，renderer 之后只能知道“有没有”，读不回内容。

## 自己的服务商

任何兼容 OpenAI Chat Completions 的服务都可以加进来，例如公司网关、OpenRouter，或本机的 Ollama、LM Studio。桌面端在 Settings → Models 里填写；也可以写进用户设置：

```json
{
  "providers": {
    "ollama": {
      "name": "Ollama",
      "baseURL": "http://localhost:11434/v1",
      "models": ["qwen3-coder"]
    },
    "gateway": {
      "baseURL": "https://llm.example.com/v1",
      "apiKeyEnv": "GATEWAY_API_KEY",
      "contextWindow": 128000,
      "models": ["team-coder", { "id": "kimi-k2.5", "contextWindow": 256000, "maxOutput": 16384 }]
    }
  }
}
```

- 名称用小写字母、数字和连字符。`models` 或 `model` 至少写一个。
- 列在某个服务商下的模型就向它要，不看前缀：上例中的 `kimi-k2.5` 会发给公司网关。没有列出的名称仍按前缀和顶层 `provider` 决定。
- 密钥取自 `apiKeyEnv` 指定的环境变量，或桌面端为它保存的密钥，绝不使用 DeepSeek 的。本机地址可以没有密钥。其他地址必须是 HTTPS。
- 没有写明时，上下文按 32,000、每次输出按 8,192 计算。请按模型的实际能力填写 `contextWindow` 和 `maxOutput`，否则长对话会过早压缩。
- 请求只带公认的字段。模型必须支持工具调用；效果取决于模型，DeepCode 没有逐一验证。
- `/model` 列出所有服务商的模型，费用显示为不可估算。

## Claude Agent SDK 实验引擎

源码 workspace 的可选依赖锁定为 `@anthropic-ai/claude-agent-sdk@0.3.310`。正常 `pnpm install --frozen-lockfile` 会安装可用平台的运行文件。没有可选依赖时 native 仍可运行；显式选择 SDK 会给出安装或回滚提示。当前桌面/VS Code 发布包不附带 SDK 运行文件。

用户配置示例：

```json
{
  "engine": "claude-sdk",
  "provider": "kimi",
  "model": "kimi-k2.5",
  "providers": {
    "kimi": {
      "apiKeyEnv": "MOONSHOT_API_KEY",
      "anthropicURL": "https://api.moonshot.cn/anthropic"
    },
    "glm": {
      "apiKeyEnv": "GLM_API_KEY",
      "anthropicURL": "https://open.bigmodel.cn/api/anthropic"
    }
  }
}
```

GLM 改为 `provider: "glm"` 与 `model: "glm-4.7"`。profile 配了自定义 `baseURL` 时，SDK 必须同时显式配置 `anthropicURL`，防止密钥被发送到推测的地址。DeepSeek 暂只支持 native。

SDK 独占 agent loop；DeepCode 的内置文件/命令工具经受控 MCP 桥进入同一审批与 sandbox。SDK 内置工具、自动 settings/plugin 加载均禁用，运行环境只注入选中厂商的凭证。当前桥接范围为 Read、Write、Edit、Bash、Grep、Glob、WebFetch、WebSearch、AskUserQuestion 及 review 工具；第三方 MCP/plugin 工具、Task、持久 shell 和 agent/mcp_tool/prompt hooks 尚未支持。SDK 检测到启用中的不支持 hook 类型时会拒绝启动，避免静默跳过。command hooks 和凭证 helper 必须在调用内完成工作；shell 结束时会清理其后台子进程，持久任务应通过原生任务系统运行。

SDK 自行管理上下文。CLI `/compact` 和会话 rewind 会说明不可用，文件 rewind 保留；`/clear` 建立新 SDK 会话。不要把 DeepCode 的 UI 消息投影当成 SDK 的完整历史。SDK session 与 engine 绑定保存在 `sessions/<id>/`，不修改 `~/.claude`。

回滚时设置 `"engine": "native"` 并新建会话。旧 SDK 记录保留；同一 session 不能直接切换引擎，SDK session 不能中途改 provider/model/endpoint；CLI 更换模型前须先 `/clear`。绑定文件丢失或版本不支持时会拒绝恢复，原历史仍保留。该限制避免重复执行工具和错误恢复。当前不提供跨引擎自动历史导入。SDK 会话暂不支持 CLI `--fork-session` 或协议 `thread/fork`；复制前会拒绝并保留源会话，避免将 UI 投影当成完整原生历史。

## 验证

```bash
pnpm typecheck
pnpm test
# 安装的真实 SDK 进程 + 本地模拟 Messages 服务；不调用厂商
DEEPCODE_SDK_SMOKE=1 pnpm --filter @deepcode/app-server exec vitest run src/engines/claude-sdk.smoke.test.ts
# 显式联网验证；只对配置了密钥的 provider 执行，会消耗对应账户额度
DEEPCODE_LIVE_TESTS=1 pnpm --filter @deepcode/core exec vitest run src/providers/multi.live.test.ts
```

截断和循环预算耗尽不再报告成功：headless 返回退出码 4；server 返回 failed 和原因。取消覆盖模型请求、审批、用户问答、摘要、命令/HTTP hooks 和受控工具队列。文件工具拒绝 workspace 之外（含 symlink）的写入，除非显式增加可写目录或使用 danger-full-access；read-only 仍然禁止写入。默认或显式 workspace-write 模式均支持 `permissions.additionalDirectories`（`/add-dir`），但 read-only 和 denyWrite 仍优先。workspace 模式拒绝硬链接文件写入；审批后会重新检查路径，review 恢复也遵守文件限制。SDK 快照编号跨轮次延续，回滚记录指向实际修改前快照；关闭快照时不会提供虚构的回滚引用。

Ubuntu/macOS CI 另行运行上述 SDK 实际进程 smoke，使用本地模拟端点和假密钥；Linux CI 也执行 bwrap/netns 的真实内核集成测试。当前 SDK 仍是实验功能：协议、权限及跨平台测试不能证明非 Claude 厂商完全兼容，也不代表签名安装包和真实长任务验收已完成。具体结果与剩余工作记录在 ADR。
