# @deepcode/desktop

DeepCode Mac 客户端（**Tauri 2 + React 18 + Vite**）。

> M6 从 Electron 切到了 Tauri（见 #58）。如果你看到任何提到 Electron /
> Tailwind / `*.template.*` 的旧资料，那是历史包袱，以本文为准。

## 架构

```
src/                 renderer（React + Vite，无 Tailwind，手写设计系统）
  main.tsx           入口
  App.tsx            Onboarding gate + 屏幕路由 + 更新 banner
  index.css          设计系统（tokens + 组件样式，镜像 docs/VISUAL_DESIGN.html）
  screens/           About / Desktop / MCPManager / Models / Onboarding / Permissions /
                     Plugins / Repl / Sessions / Settings / Skills / Usage
  components/        Sidebar / InspectorRail / ToolCard / UpdateBanner …
  lib/               tauri-api（renderer↔Rust IPC 封装）· protocol-client ·
                     protocol-agent · repl-stream · updater …
                     conversation / session-store：每个线程一份会话状态
                     attention-queue / workspaces / use-host：服务端可选能力
                     i18n / zh：界面文字。写 `t('English text')`，再到 zh.ts 加中文；
                     缺翻译编译不过，绕开 t() 的界面文字测试不过
                     appearance：主题；颜色都是 index.css 里的变量，深浅各一套
  preview-app.tsx    浏览器里的预览夹具（不进产物），数据见 preview-parallel.ts、preview-changes.ts
src-tauri/           Rust 主进程
  src/app_server.rs  bundled runtime 启停、stdio 与 crash event
  src/commands.rs    #[tauri::command] —— renderer 通过 invoke() 调用
  src/credentials.rs 凭据保存与无密钥状态查询
  src/settings.rs    设置持久化
  src/notices.rs     系统通知的文字（中英文），renderer 只能指定种类和语言
  src/appearance.rs  标题栏随主题变化
  src/file_preview.rs 只读文件预览（不包含工作区变更能力）
  src/snapshots.rs   app-server snapshot 的只读 Diff/History 投影
  src/lib.rs         Tauri builder / 插件注册
  tauri.conf.json    窗口 + 构建 + 打包配置
  capabilities/      权限能力声明
  Entitlements.plist hardened-runtime entitlements（公证用）
```

renderer ↔ Rust 的 IPC 边界由 `src/lib/tauri-api.ts` 封装，契约测试见
`src/lib/tauri-api.test.ts`（#84）。

app-server 由 Tauri 作为 target-specific sidecar 监督。`apps/server` 会被打成单个
`app-server.cjs` resource，Node runtime 通过 `bundle.externalBin` 进入 `.app`；renderer 只能通过
Rust commands 与版本化协议通信，不能直接使用 shell plugin。provider、agent loop、tools、权限、
session materialization 和凭证明文都只存在于 sidecar；renderer 不再带有第二套运行时。

## 开发

依赖在 monorepo 根 `pnpm install` 一次装好；Rust 工具链 + Tauri CLI 见下。

| 命令                         | 作用                                               |
| ---------------------------- | -------------------------------------------------- |
| `pnpm dev`                   | 仅 Vite dev server（5173）—— 一般由 Tauri 自动拉起 |
| `pnpm tauri:dev`             | 完整 app：Tauri 启 dev server + 原生窗口，热重载   |
| `pnpm build`                 | `tsc -b` + `vite build` → `dist/`（renderer 产物） |
| `pnpm tauri:build`           | 构建包含 runtime + app-server 的 `.app`            |
| `pnpm tauri:build:universal` | universal-apple-darwin 通用二进制                  |
| `pnpm typecheck`             | `tsc -b`                                           |
| `pnpm test`                  | `vitest run`（lib 单测 + IPC 契约测试）            |

`tauri.conf.json` 的 dev/build hooks 会先生成 app-server bundle 和目标 runtime，再启动 Vite 或
Tauri release build，所以平时只跑 `pnpm tauri:dev` 即可。

### 并行会话

多个线程可以同时跑。每个事件都带线程 id，由 `SessionStore` 归到对应的会话；当前显示哪个会话，只决定
画什么，不影响消息、停止和批准发给谁。“需要我”队列和工作区是服务端的可选能力，
`initialize` 没有声明时不显示入口，也不发相应请求。方案与完成情况见
[docs/ORCA_MIRA_ADOPTION_PLAN.md](../../docs/ORCA_MIRA_ADOPTION_PLAN.md)。

- 批准按钮在请求出现或移动位置后约半秒内不响应鼠标和键盘，以免双击的第二下批准了另一个请求。拒绝和
  停止不受影响。
- 重新打开会话时使用设置里的默认权限模式；如果离开时的模式更严格，就保持离开时的模式。重新加载窗口和
  重启应用后也一样。
- 新工作区准备好时，如果你已经转到别的会话或页面，或正在输入，界面不会跳转，工作区会出现在侧栏里。创建时间长
  可以先收起表单，创建会继续；归档时只锁住那个工作区，其他会话照常使用。

### 预览夹具

不需要 Tauri 和后端，跑 `pnpm dev` 后用浏览器打开：

| 地址                                                                         | 内容                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `http://localhost:5173/preview-app.html`                                     | 服务端没有声明可选能力                                                   |
| `http://localhost:5173/preview-app.html?scenario=parallel`                   | 三个工作区；等批准、等回答、失败、完成、运行中的会话各一个               |
| `http://localhost:5173/preview-app.html?scenario=parallel&capabilities=none` | 同样的会话，没有可选能力；也可以只写 `workspaces` 或 `attention`         |
| `http://localhost:5173/preview-app.html?capabilities=changes&checks=failed`  | 批注、提交、推送、PR 和检查；`checks` 也可以是 `pending`，不写就全部通过 |

输入 `fixture:hold` 得到一个一直运行的回合，`fixture:question` 得到提问，`fixture:fast` 得到在
`turn/start` 返回前就结束的回合，其他文字得到一个等待批准的回合。`pnpm test:e2e` 用的就是这个夹具。

### 前置工具

- Node ≥ 22、pnpm
- Rust 工具链（`rustup`）—— Tauri 主进程是 Rust
- 通用构建需 `rustup target add aarch64-apple-darwin x86_64-apple-darwin`
- 通用构建还要求 `DEEPCODE_NODE_RUNTIME` 指向同时含 arm64/x86_64 的通用 Node binary

## 打包 / 签名

- 产物配置在 `src-tauri/tauri.conf.json`，公证 entitlements 在
  `src-tauri/Entitlements.plist`。
- 签名 + 公证需要 Apple Developer ID 证书，以及 `APPLE_ID` /
  `APPLE_APP_SPECIFIC_PASSWORD` 等环境变量（CI 走 secrets）。
- release CI 固定 Node 22.23.1，校验官方 SHA256 后才进入 Tauri 打包；nested runtime 先签，outer
  `.app` 后签，再做 strict deep verification 与 notarization。

详见 `docs/DEVELOPMENT_PLAN.md` §4 / §4a / §4b。
