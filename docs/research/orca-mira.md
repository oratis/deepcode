# Orca 与 Mira 调研报告

> 调研日期：2026-12-24，实机走查 2026-12-25 · 基线 DeepCode `main@e4be75f`（0.5.3）
> 调研对象：**Orca** 1.4.321（`orca.dev`，Stably AI）与 **Mira** 0.0.919（`mira.pro`，Mirasim, Inc.）
> 一手证据：两款应用的 macOS arm64 安装包静态检查，以及从安装包直接启动后的界面走查（未安装，未运行 agent 任务）
>
> **本文只做事实描述与证据分级，不含 DeepCode 改造方案。** 方案见配套文档
> [`docs/ORCA_MIRA_OPTIMIZATION_PLAN.md`](../ORCA_MIRA_OPTIMIZATION_PLAN.md)。

---

## 0. 结论先行

1. **两款产品都是"外壳"，不是 agent。** 它们启动用户已安装的第三方 CLI agent（Claude Code、Codex 等），自己不做
   agent loop，也不提供默认的权限沙箱。Orca 是开发者向的"agent IDE"，Mira 是团队向的"agent 工作区"。
2. **两者的共同主轴是并行与注意力管理**：多会话同时运行、每个会话的状态指示、"等你处理"收件箱、消息排队与中途纠正、
   每任务一个 git worktree。这正是 DeepCode 桌面端目前没有的部分。
3. **两者都已内置 DeepSeek Harness（`@deepseek-ai/dsh`）**，安装包中可直接查到相关字符串。DeepCode 不在任何一方的
   内置 agent 名单里。
4. **两者的方向在分化**：Orca 在往 Bots、连接器、移动端、插件市场扩张；Mira 在往团队聊天、任务看板、额度转售、云主机
   扩张。编码会话在两款产品里都在变成"下一层"。
5. **两者的弱点相同**：默认免确认运行 agent（实机确认：Orca 首次引导里 Yolo 模式默认打开，Mira 的 Claude Code
   默认为 Bypass）、单机无沙箱、Electron 资源占用高、发版过快导致不稳定。第三方评测反复
   提到"并行不是瓶颈，验证和评审才是"。

## 1. 调研范围与证据分级

| 等级  | 含义                   | 本次来源                                                                                      |
| ----- | ---------------------- | --------------------------------------------------------------------------------------------- |
| **A** | 一手，本机核验         | 实机界面走查；安装包签名与公证、`Info.plist`、资源目录、包内引导媒体；对 DeepCode 源码的检索  |
| **B** | 官方自述，经抓取后转述 | `orca.dev` 文档与更新日志、`github.com/stablyai/orca` 仓库与 API、`mira.pro` 文档、定价、日志 |
| **C** | 第三方，可能有立场     | Hacker News、Product Hunt、个人博客、竞品对比页                                               |

**没有做到的部分**（读结论时请一并考虑）：

- **走查没有运行任何 agent 任务。** 因此没有看到这些功能的实际表现：消息排队与中途纠正、运行中和等待中的状态
  指示、权限请求卡片、子 agent 条、Mira 的 Turn island 和助手派活。这些描述仍来自官方文档（B）和包内短片（A）。
- **走查用的是空账号和一个临时演示仓库。** 没有连接 GitHub，所以没有看到 PR、Checks 和 issue 列表有内容时的样子。
  Orca 的行内批注入口没有触发出来（推测需要鼠标悬停），仍以包内功能图为证。
- Mira 在走查时已处于登录状态，没有看到登录页；"必须登录"仍为 B。
- **没有使用本机 Chrome 里已打开的标签页。** Claude in Chrome 扩展未连接到当前账号，官网内容改用网页抓取获得。
  抓取返回的是摘要转述，个别数字和按钮名可能有偏差。
- **Orca 包内的功能图录制于 2026 年 3 至 5 月**，早于 Chat UI 成为默认界面和 App rail 上线，代表旧界面。Mira 包内
  的引导短片随 0.0.919 构建，代表新界面。
- 两款产品的融资、活跃用户数均无可靠公开数据，本文不引用。

## 2. Orca

### 2.1 定位与基本事实

| 项目     | 事实                                                                                                    | 等级 |
| -------- | ------------------------------------------------------------------------------------------------------- | ---- |
| 定位     | 自称 agent IDE / ADE：并行运行多个 CLI agent，每个任务一个 git worktree                                 | B    |
| 厂商     | Stably AI（YC W22）；安装包签名主体为 Lovecast LLC，Team ID `6CX3WHS9HZ`                                | A、B |
| 版本     | 1.4.321，2026-12-23 发布；Apple 公证并已 staple；最低 macOS 13.4                                        | A    |
| 开源     | MIT；抓取时约 20.8 万 star、open issue 约 8,100                                                         | B    |
| 发版节奏 | 稳定版基本每天一版，另有 RC 预发布                                                                      | B    |
| 商业模式 | 桌面端和移动端免费，不转售模型；Enterprise 只有"联系我们"；`/pricing` 返回 404                          | B    |
| 目标用户 | 已经在写代码、会读 diff 的开发者；文档明说不是 no-code 工具                                             | B    |
| 自我限定 | 不是模型、不是 git 的替代、不是托管服务；文档明说 worktree 不是安全沙箱，默认用免确认参数启动各家 agent | B    |

### 2.2 界面结构

**来自官方文档（B）：**

- **左侧栏**分 Projects、Bots、Threads 三个区。Projects 下按项目列出 worktree 卡片，卡片支持置顶、嵌套、拖拽
  排序和多选批量操作，未读用加粗表示。
- **状态指示**：工作中是转圈；等输入或等权限是琥珀色问号，并计入侧栏的"Needs You"计数；完成是绿点；失败是红点；
  空闲是灰点。
- **Activity inbox**：把"完成的回合、等你的 agent、Bot 的待办"合成一个按时间倒序的收件箱，已读状态跨设备同步。
- **中央区**是 tab 加分屏。tab 类型有终端、结构化聊天、编辑器、浏览器、diff、PR 视图，任意类型可以混排分屏。
  每个 worktree 保存自己的整棵分屏树，切换 worktree 就切换整个视图。
- **右侧栏**有 Files、Source Control、Checks（CI 和评审评论）、Agents（会话历史）、Ports。
- **状态栏**显示各家订阅的用量条、agent 活动、更新提示。
- 没有独立的命令面板，等价物是 Jump Palette（⌘K）、Quick Open（⌘P）和 tab 栏的 `+` 搜索框。

**来自安装包内的功能图（A，旧界面）：**

- 左侧是按仓库分组的 workspace 列表，每行带分支名和 PR 编号；中间是全高终端，直接显示第三方 agent 的原生 TUI；
  右侧是文件树。
- 任务视图是一张 GitHub issue 表格，有 Epics、PRs、Issues 等筛选页签，列出类型、负责人、状态。
- diff 视图可以在行号处点击添加评论（"Annotate AI Diff"）。
- 内置浏览器与终端、Markdown 文件并列为 tab；地址栏旁有元素选取按钮（Design Mode）。
- 状态栏的用量条同时显示两家订阅的 5 小时和每周额度百分比。
- 设置页左侧导航为 General、Git、Appearance、Terminal、Notifications、Shortcuts、Stats & Usage、SSH，下方按
  仓库单独配置（显示名、徽标颜色、默认 worktree 基线、worktree hooks）。

**实机走查 1.4.321（A，新界面）：**

- **首次引导四步**：选 Chat UI 还是终端（默认并推荐 Chat UI）、选默认 agent、选主题、设通知。第二步里
  **"Yolo mode"开关默认是打开的**，说明文字写着 agent 会不经询问运行命令和改文件，部分还会绕过自身沙箱。
- **agent 清单共 47 个**，其中 25 个支持 Chat UI，22 个标注"在终端中打开"。DeepSeek Harness 属于前者，Reasonix
  属于后者。清单里没有 DeepCode。
- **最左是图标栏**：Workspaces、Activity、Tasks、Automations、Plugins。第二列从上到下是搜索、Bots、Projects；
  没有看到文档所说的 Threads 区，可能空时不显示。
- **Activity 的空状态说明了它的边界**：等你处理的 agent、Bot 给你的任务、已完成的工作进收件箱；**运行中的 agent 不进，
  只留在工作区卡片上**。
- **新建 worktree 对话框**很短：项目、运行位置、来源（智能识别、GitHub、分支、名称四选一）、基线分支、agent，外加
  "连续创建"开关。名称可留空，自动取一个海洋生物名；agent 开始工作后再按任务改名。创建后提示配置 setup 脚本。
- **源码管理面板**：提交信息框（可由 AI 生成）、Stage All、逐文件增减行数、撤销；下拉里有 Push、Force Push、Fetch。
  文件 tab 可在内容和 diff 之间切换，diff 有词级高亮、单块回退、统一与并排切换。窗口在后台时该面板约 50 秒没有
  刷新，仍显示"No changes"。
- **输入框的权限控制分四档**：逐次询问、接受编辑、代我批准、完全访问。最后一档用警示色。
- **`+` 菜单**可开终端、浏览器、Markdown、手机模拟器或任一已装 agent。
- **通知设置**把"任务完成"和"需要输入"分成两个开关；正在看的 worktree 默认不通知；Dock 未读数默认关闭；系统没有
  放行通知时，页面顶部直接提示。
- **工作区清理规则**：按已合并、无改动、30 天不活跃三类自动删除，默认全关，每条都能先预览会命中哪些；未合并的分支
  保留。只有"Bot 已完成的工作区"默认自动清理。
- **更新策略**三档：关闭、只检查、自动安装，默认只检查；可设置延迟若干天再提示新版本。
- **退出分两种**：普通退出保留终端会话，下次启动重新挂接；"Quit Completely"会先弹窗说明后果，再停掉全部会话。
- **Orca 账号是可选的**，只用于分享和手机中继。匿名用量上报默认打开。

### 2.3 功能要点（B，除非另注）

| 领域           | 要点                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent 接入     | 任意 CLI agent 都能在终端里跑；实机清单为 47 个（A；官方各处写 27 至 42 个不等）。深度集成 Claude Code、Codex、Cursor                                                   |
| 结构化聊天     | 25 个 agent 可用（A），与终端一键互切。支持消息排队与中途纠正、Rewind（可连同文件回滚）、Fork、`/btw` 旁支提问、内联 diff 卡片、子 agent 与后台任务条                   |
| 多账号与配额   | 追踪 14 类 provider 用量，**含 DeepSeek 余额**；到限额自动换号，或等额度重置后自动续聊                                                                                  |
| Worktree       | 真 git worktree；仓库内 `orca.yaml` 配置 setup 和 archive 脚本、共享目录软链；`.worktreeinclude` 复制 `.env` 等被忽略文件；同步基线时把本地独有提交备份到备份分支       |
| 会话恢复       | 后台 daemon 持有 PTY，应用退出、更新、崩溃后 agent 继续运行并重新挂接。安装包里 daemon 协议版本为 75，且声明可挂接 1 至 75 的全部旧版本（A）                            |
| Diff 审阅      | 行内写 Markdown 评论，批量发给 agent，可标记已解决；标注 AI 写的行和人写的行                                                                                            |
| Git 与评审     | stage、commit、push、amend、提交图；冲突和 hook 失败可"交给 AI"；GitHub 最深（Checks、Actions 日志、评论回复、合并队列、"修复失败的检查"），另支持 GitLab、Bitbucket 等 |
| Issue 跟踪     | GitHub、GitLab、Linear、Jira 统一成任务抽屉；从 issue 一键建 worktree                                                                                                   |
| 内置浏览器     | 每个 worktree 一个 Chromium，可导入 Chrome 的登录和扩展；Design Mode 把选中元素的 HTML、样式、截图发给 agent；agent 可用 CLI 操作浏览器                                 |
| 编辑器         | Monaco，带定义跳转、引用、Vim 模式；自我定位是"编辑器优先"，不是完整 IDE                                                                                                |
| 自动化         | 定时任务（cron、预设、RRULE），可带前置检查命令，支持错过后的宽限补跑                                                                                                   |
| Bots（Beta）   | 2026-11 推出的具名"AI 队友"，有记忆文件、模板，可接 Slack、Discord、Telegram、飞书、iMessage 等                                                                         |
| 远程与移动     | SSH worktree、无头 `orca serve`、WSL、自带云账号的 Cloud VM（实验）；iOS 和 Android 应用（Beta）                                                                        |
| 通知           | 系统通知、声音（包内有 9 种，A）、Dock 徽标；可按机器或 workspace 静音                                                                                                  |
| MCP 与 Skills  | MCP 集中管理，统一处理 OAuth，可按 agent 和 workspace 开关；扫描各家 agent 的 skill 目录                                                                                |
| 插件（Alpha）  | 四个执行层级：纯数据、声明式、沙箱 UI、可信 worker；应用内目录列出 1,567 个，安装按钮写作"Review & install"，高权限插件标"Full access"（A）                             |
| CLI            | `orca` 命令让 agent 反过来操作 IDE。包内 CLI 模块覆盖 worktree、终端、浏览器、computer use、模拟器、自动化、Linear、Jira、Slack、飞书、Telegram 等四十多个领域（A）     |
| 遥测与企业管控 | 匿名遥测发往 PostHog，可关闭；支持 MDM 下发强制登录、限定组织、关闭遥测                                                                                                 |

### 2.4 技术栈

| 层       | 事实                                                                                                                                                 | 等级 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 桌面壳   | Electron 加 Squirrel 更新器；安装包 334 MB                                                                                                           | A    |
| 前端     | React、Tailwind、xterm.js、Monaco、tiptap                                                                                                            | B    |
| 进程     | 常驻 daemon（`orcad`）、Rust 终端宿主（`orca-terminal-host`）、Bun AOT 运行时、node-pty、ssh2                                                        | A    |
| 原生辅助 | `Orca Computer Use.app`、`Orca Menu Bar.app`、worktree 写时复制克隆工具、20 MB 的 `agent-browser` 二进制、本地语音转写                               | A    |
| 权限声明 | `Info.plist` 申请日历、通讯录、提醒事项、蓝牙、定位、相机、麦克风等大量系统权限，理由统一是"终端里启动的开发工具可能需要"                            | A    |
| 默认风险 | 首次引导里 Yolo 模式默认打开；包内 5 个文件含 `--dangerously-skip-permissions`，与文档一致                                                           | A    |
| DeepSeek | 包内 8 个文件含"DeepSeek Harness"，2 个含 `@deepseek-ai/dsh`，4 个含 Reasonix。实机清单确认 dsh 支持 Chat UI（A）；文档称走 ACP profile（B，未核对） | A、B |

### 2.5 近三个月的方向（B）

- **从终端优先转向聊天优先**：10 月起结构化聊天成为默认界面。
- **从并行 IDE 扩成 Bot 平台**：11 月推出 Bots，一周内接上十余种连接器。
- **多账号配额调度**成为卖点：自动换号、额度重置后自动续聊。
- **远程、移动、多窗口**全面铺开；补编辑器短板（定义跳转、Vim）。
- **明显在做中国市场**：飞书、GLM、Kimi、Qwen、DeepSeek、MiniMax、简繁中文界面。

### 2.6 用户反馈（C，除非另注）

**亮点**：跨平台可用（尤其 Linux）；未聚焦窗格的状态指示让并行可管理；定时自动化实用；高票需求（多窗口、
多仓库项目、Vim 模式）兑现快。

**槽点**：

- 每日发版带来不稳定。open issue 里有自动更新杀掉运行中终端、更新后 daemon 残留占内存、更新后丢失系统权限等（B）。
- Electron 资源占用高；每个 worktree 重复一份依赖，占磁盘。
- 编辑器弱，LSP 是高票未满足需求（B）。
- 默认免确认启动被多处点名；Docker 沙箱是高票未满足需求（B）。
- 战略层质疑：并行不是瓶颈，验证和评审才是；各家 CLI 已自带 worktree 和子 agent；切换成本近零，盈利模式不明。

## 3. Mira

### 3.1 定位与基本事实

| 项目     | 事实                                                                                               | 等级 |
| -------- | -------------------------------------------------------------------------------------------------- | ---- |
| 定位     | 闭源"agent workspace"：把 11 个未改动的第三方 CLI agent 装进一个工作台，叠加团队协作和任务分派     | B    |
| 厂商     | Mirasim, Inc.；Team ID `NUN5N73KSG`；2026-12-02 由 Mirasim 改名 Mira，CLI 和数据目录仍叫 `mirasim` | A、B |
| 版本     | 0.0.919，2026-12-23；Apple 公证并已 staple；最低 macOS 13.0                                        | A    |
| 发版节奏 | 约 130 天里版本号涨了约 725；公开更新条目约每天 1.5 条                                             | B    |
| 登录     | **必须登录**才能使用（Google、GitHub、Apple、X、passkey 或邮箱验证码）                             | B    |
| 目标用户 | 从多 agent 并行的开发者扩展到小团队和非工程角色（产品、市场、销售、电商等）                        | B    |
| 中文市场 | 微信支付、企业微信 bot、腾讯会议、Gitee、拼音搜索、案例以人民币计价                                | B    |

### 3.2 界面结构

**来自安装包内 0.0.919 的中文引导短片（A）：**

- **最左是图标栏**：空间、消息、会话、任务、文件、成员、应用等页面图标，底部是头像。
- **第二列是当前页的列表**。会话页的列表顶部标注当前主机（"本机"），有搜索框（⌘K），下面分"最近"、"工作区"
  （按文件夹）、"助手"三组。每行有状态圆点、所用 agent 的头像徽标、相对时间。
- **中间是会话**，顶部可以有多个 tab（会话与文档并排）。工具调用折叠成一行摘要，例如"执行了 1 条命令，读了 2 个
  文件，搜索了 1 次"和"改了 1 个文件 +1 −1"。每个回合底部显示耗时和计划步骤进度（如 `1m10s · 4/5`）。
- **输入框**下方依次是附件按钮、agent 与模型选择（同时标注额度来源，如"自带账号"）、推理强度、停止按钮；
  输入框外面还有当前工作区的标签。
- **右侧可以并排打开 Mira Bot 对话**。Bot 把请求派给具名助手，每条派活显示成一张卡片：助手名、状态
  （进行中、已完成）、当前步骤（"第 5/5 步：两端截图"）。
- **最右是工具栏**：助手任务（带未读数）、运行中的页面（带端口数）、用量、通知、设置。
- **"助手任务"面板**分"等你"和"在跑"两组。
- **"新建助手"表单**的字段是：名字、智能体、额度来源、模型、推理强度、工作区、职责、技能、MCP 服务器。
- 引导短片使用浅色主题。

**来自官方文档（B）的补充：**

- 七个页面：Chats、Sessions、Work items、Library、Workspaces、Members、Automations。
- 会话舞台分三层：Group（整套布局）、Tile（分屏里的一格）、Tabs。窗格太窄时自动折叠成 tab。
- **Turn island**：屏幕顶部的状态条，可以直接答复权限请求和不超过 4 项的选择题。
- ⌘K 搜索会话（等你处理的排最前）、命令、对话全文、设置项。

**实机走查 0.0.919（A）：**

- **首页引导**先列出本机已登录的 agent，再让用户在"自己的项目"和"Mira Bot"之间选一个起点。页面写明凭证留在本地、
  不改配置。
- **三栏布局**与短片一致：左侧图标栏、会话列表、会话；右侧常驻 Chats 面板。图标栏上的页面可以由用户固定或取消固定，
  共八个：Chats、Sessions、Library、Members、Work items、Plugins、Workspaces、Automations。
- **agent 清单共 11 个**，DSH 排第四，介绍为 DeepSeek 的插件组合式 harness。每个 agent 一行，直接显示 5 小时、7 天和
  单个模型的额度用量与重置倒计时。
- **Claude Code 的"Access"默认为 Bypass**，说明是执行前不逐步征求同意。**会话输入框不显示这个状态**，只有附件、
  agent 与模型、推理强度；要到设置里的 agent 详情页才看得到。
- **模型设置页**：填 endpoint 和 API key 后点"Scan"自动发现模型；下方有 DeepSeek、Moonshot Kimi、智谱 GLM、
  阿里 Qwen、OpenRouter 等预设；可从已有工具导入配置。
- **收件箱设置**："AI 分拣"默认打开，写要点、合并重复项。它会消耗额度，走查时自动选用的是本机 Claude Code 登录和一个
  轻量模型。系统通知只有一项："任务需要你决定"。
- **Work items** 顶部有"全部、分配给我、等我处理"三个视图，可切换列表和看板。
- **外观**：2 款浅色和 6 款深色主题，可跟随系统。

### 3.3 功能要点（B，除非另注）

| 领域         | 要点                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent 接入   | Claude Code、Codex、**DSH（DeepSeek Harness）**、Kimi Code、Qwen Code、OpenCode 等 11 个。原样启动官方 CLI，只把模型地址指向本地透传代理，不改用户已有配置 |
| 付费来源     | 每个会话三选一：自己的订阅或 API key（Mira 不收费）、个人额度、空间额度。可导入 CC Switch 等已有配置；支持 Ollama 等本地模型                               |
| 并行         | 每个会话独立进程、独立队列，不在屏幕上也继续跑；可设并发上限，超出的显示"等待空位"                                                                         |
| Worktree     | 输入框旁勾选即自动建 worktree 和分支；新 worktree 首次运行 setup 脚本前，先列出要复制的文件和要执行的命令请用户批准                                        |
| 排队与纠正   | 四个动作：Send（排到队尾）、Steer（在当前回合下一步注入）、Stop & run（打断并立即运行）、Remove。回合失败后队列暂停                                        |
| 分叉与回退   | 从任意回复开新会话；Re-run 重跑并丢弃之后的回合；Rewind 可选恢复对话、代码或两者                                                                           |
| 会话间通信   | 用 `@session` 连接会话，agent 获得列出、读取、发消息、启动会话等工具；有突发限速、链深上限、乒乓熔断等防循环限制                                           |
| 任务与目标   | Work items 有列表、看板、表格三种视图，可从 GitHub、GitLab、Jira 导入；`/goal` 进入"目标房间"，一侧对话，一侧只读规格（验收标准、范围、非目标）            |
| Git          | stage、commit、push、AI 写提交信息、分支切换、PR 与 CI 状态。**Mira 的官方对比页承认逐行 diff 评审、PR Checks 页、Design Mode 不如 Orca**                  |
| 浏览器与电脑 | 默认全关。三种浏览器通道（内嵌、独立 Chrome、浏览器扩展）。包内自带 Chrome 扩展 0.1.8，申请 `debugger`、`tabs`、`tabGroups`、`nativeMessaging` 权限（A）   |
| 自动化       | 用自然语言创建；**只在 Mira 打开时运行，错过不补跑**；连续 3 次失败进入"需要关注"                                                                          |
| 远程与移动   | 本机可免费变成最多 3 人的协作空间（端到端加密中继）；付费云主机；iOS、Android、Web                                                                         |
| 协作         | 频道、私信、共享会话、协作文档、空间内应用、发布页面和服务                                                                                                 |
| 沙箱         | **只在团队空间出现**：协作者的回合跑在沙箱里（macOS 用 Seatbelt）。单人本地使用没有 Mira 自己的沙箱层（此句为推断）。包内有 `mirasim-sandboxd` 二进制（A） |
| 扩展         | Skills（SKILL.md 格式）、基于 MCP 的连接器目录（官方称 170 多个）、35 个社交平台的数据接口（按调用计费）                                                   |
| 隐私         | 用自己的账号或本地模型时直连 provider；用 Mira 额度时走中继，政策称输入输出可能用于改进产品；本地用量记录默认开启                                          |

### 3.4 技术栈

| 层       | 事实                                                                                                      | 等级 |
| -------- | --------------------------------------------------------------------------------------------------------- | ---- |
| 桌面壳   | Electron 加 Squirrel 更新器；安装包 116 MB。官方文档没有说明框架                                          | A    |
| 架构     | 桌面应用启动一个本地 server（包内 `server-main.cjs` 约 20 MB），界面是它的客户端；同一套界面也用于 Web 版 | A、B |
| 组件     | Monaco、node-pty、ripgrep、`mirasim-sandboxd`、`computer-use-ax-helper`、`mirasim-screen`、语音模块       | A    |
| 权限声明 | 相机（"Mira Live 拍一张照片"）、麦克风（语音对话）、桌面、文稿、下载、网络卷、可移动卷、本地网络          | A    |
| 连接器   | 包内带有抖音、快手、微博、今日头条、腾讯会议、TikTok、Reddit、Instagram 等数十个平台的图标                | A    |
| DeepSeek | `server-main.cjs` 中 `@deepseek-ai/dsh` 出现 8 次，"DeepSeek Harness"出现 2 次                            | A    |

### 3.5 商业模式（B）

本地工具免费，靠模型额度转售、云主机和团队订阅收费。

| 方案          | 价格                | 主要内容                                         |
| ------------- | ------------------- | ------------------------------------------------ |
| Free          | $0                  | 自带账号或 key、11 个 agent、本机协作空间 3 人   |
| Personal Plus | $19 / 30 天         | 社交数据接口、组网最多 10 台电脑、每月 10 额度   |
| Space Plus    | $19 / 空间 / 月起   | 6 人、按工作区设权限、发布、模型白名单与花费告警 |
| Cloud space   | $49 至 $249 / 30 天 | 托管的 Linux 或 Mac 主机                         |
| Enterprise    | $30 / 席 / 月起     | 组织、席位池、审计日志                           |

定价页内部有不一致：同一模型的额度倍率在不同位置写法不同。

### 3.6 近三个月的方向（B）

从"多 agent 并行的会话网格"转向"人和助手优先的团队工作区"。10 月上线观察者角色、协作文档、Mira Bot；11 月
上线任务看板、自动化、助手市场、插件市场；12 月改名、推出付费方案，新界面成为默认。编码会话降为下一层。

### 3.7 用户反馈（C）

独立反馈很少，没有找到 Hacker News 或 Reddit 讨论。

**亮点**：自动识别本机已装的 agent 并带入历史会话，不改本地配置；自带订阅与统一额度可以灵活切换；用量和费用
透明。Product Hunt 2026-12-06 日榜第一。

**槽点**：必须登录；闭源；0.0.x 版本太频繁，界面经常变；多开任务时卡顿（Windows 更明显）；学习曲线比单窗口
工具陡；本地用量记录默认开启。官方自己承认过促销账号被倒卖、卸载 bug 影响共享 skill 目录等问题（B）。

### 3.8 两款应用在本机留下的内容（A）

走查前后对比了本机文件，两款应用都没有改动 Claude Code 的 `settings.json`，也没有给 Codex 写入配置文件或 hook。

| 项目     | Orca                                                              | Mira                                |
| -------- | ----------------------------------------------------------------- | ----------------------------------- |
| 新建目录 | `~/orca`、`~/Library/Application Support/orca`                    | `~/Default-Workspace`、`~/.mirasim` |
| 后台进程 | 把终端宿主复制成独立的 `Orca Agents.app` 运行，关闭主窗口后可继续 | 主进程下的本地 server               |
| 空闲内存 | 约 460 MB，12 个进程                                              | 约 760 MB，10 个进程                |

内存是各进程常驻内存的简单相加，单次采样，会重复计算共享部分，只能说明量级。

## 4. 共性与差异

| 维度     | Orca                              | Mira                               |
| -------- | --------------------------------- | ---------------------------------- |
| 一句话   | 开发者的 agent IDE                | 团队的 agent 工作区                |
| 开源     | MIT                               | 闭源                               |
| 登录     | 本地使用不需要                    | 必须                               |
| 收入     | 暂无公开收费                      | 额度转售、云主机、订阅             |
| 界面重心 | worktree 卡片、终端、diff、PR     | 聊天、助手、任务、文档             |
| 最强项   | 逐行 diff 评审、GitHub 集成、终端 | 排队与纠正、团队协作、付费来源切换 |
| 单机沙箱 | 无（文档明说）                    | 无（推断）                         |
| 默认权限 | 引导页 Yolo 默认打开（A）         | Claude Code 默认 Bypass（A）       |
| 权限可见 | 输入框内四档可选（A）             | 输入框不显示（A）                  |
| 自动化   | 可补跑                            | 应用关闭即停，不补跑               |
| 安装包   | 334 MB                            | 116 MB                             |

**共性**：都是 Electron；都不做 agent loop；都以 worktree 隔离任务；都有状态指示、收件箱、消息排队、Fork 和
Rewind、内置浏览器、移动端、自动化、MCP 集中管理；都在 2026 年下半年从"编码工具"向"Bot 或助手平台"扩张；
都已接入 DeepSeek Harness 并面向中文用户做了本地化。

## 5. 与 DeepCode 直接相关的事实

1. **DeepCode 是这两款产品的反面。** DeepCode 自己做 agent loop、统一权限策略、OS 级沙箱、会话日志和变更账本，
   但桌面端一次只能运行一个回合（`apps/desktop/src/App.tsx:59` 的 `navigationLocked`）。两款竞品没有前者，
   强在后者。
2. **DeepCode 的安装包是 38 MB**（`docs/research/harness-v053-validation.json`），约为 Mira 的三分之一、
   Orca 的九分之一。
3. **两款竞品接入第三方 agent 的主要通道是原生 CLI 加 ACP。** DeepCode 目前没有 ACP 适配器；它排在 Harness 方案的
   H11。在此之前，DeepCode 只能作为"任意 CLI"在 Orca 的终端里运行，得不到状态指示和结构化聊天。
4. **两款竞品都不提供的东西**：模型调用前的权限裁决、默认开启的文件和网络沙箱、可回滚的变更账本、应用关闭后仍由
   系统调度的定时任务。这些 DeepCode 已经有，但桌面端大多没有界面。
5. **两款竞品验证过的交互**，DeepCode 的协议或核心已有基础但界面没有：`thread/fork`（协议已有，无客户端调用）、
   worktree 模块（只有 agent 工具，无界面）、审批的"始终允许"选项（桌面的协议客户端已支持，界面只有一次性
   允许）、cron 触发器（只有 CLI）。

## 6. 来源

**实机走查（A）**

- 2026-12-25，两款应用从只读挂载的安装包启动。Orca 用临时演示仓库走完引导、新建 worktree、diff、源码管理和设置；
  Mira 只浏览页面和设置，没有修改任何选项。走查中关闭了 Orca 引导页的 Yolo 开关。

**安装包（A）**

- `orca-macos-arm64.dmg`：下载自 `github.com/stablyai/orca` 的 release 资源；`Orca.app` 的 `Info.plist`、
  `Contents/Resources`、`onboarding/feature-wall`。
- `Mira-0.0.919-arm64.dmg`：下载自 `cdn-assets.mirasim.ai`；`Mira.app` 的 `Info.plist`、`Contents/Resources`、
  `app.asar` 内的引导短片。

**Orca（B）**

- <https://orca.dev>、<https://orca.dev/docs>（worktrees、agents、review、browser、cli、bots、mobile 等章节）、
  <https://orca.dev/changelog>
- <https://github.com/stablyai/orca>（README、`package.json`、releases、issue 搜索）

**Mira（B）**

- <https://mira.pro>、<https://mira.pro/docs>（workbench、sessions、queue、branches、orchestrate、team、
  computer-use、privacy 等章节）、<https://mira.pro/changelog>、<https://mira.pro/pricing>、
  <https://mira.pro/compare/orca>

**第三方（C）**

- <https://news.ycombinator.com/item?id=47549197>
- <https://www.ycombinator.com/companies/stably-ai-orca>
- <https://yage.ai/share/ade-orca-verification-before-concurrency-en-20261216.md>
- <https://blog.openreplay.com/orca-ai-coding-ide/>
- <https://producthunt.com/products/mirasim>
- <https://www.woshipm.com/ai/6507500.html>
