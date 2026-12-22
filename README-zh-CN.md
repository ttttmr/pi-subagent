# @ttttmr/pi-subagent

[English](README.md) | 简体中文

为 Pi 提供持续存在的子 Agent、双向消息、独立上下文和嵌套协作。只有 **Agent 与 Message**，没有任务状态机、结果提交接口、工作流/审批框架或权限策略。可选的 **agent profile** 只提供模型、思考强度和系统提示，是配置，不是角色或权限边界。

Agent-only 与只读 TUI 已实现：类型检查及确定性/原生无模型测试套件通过；新版真实模型验证覆盖直连通信、恢复、旧格式兼容、生命周期控制和 agent profile，详见[验证记录](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/agent-only.md)。Linux 与四进程兄弟组合尚未实测。

## 安装

要求 Node.js ≥ 22.19、Pi ≥ 1.5.2（1.x）和可用模型认证。确定性/原生无模型验证基线为 Pi 1.5.2、macOS；链接中的真实模型记录保留各次运行使用的版本。

```bash
pi install npm:@ttttmr/pi-subagent
```

安装包包含扩展和 `agent-coordination` Skill。新开 Pi 会话或执行 `/reload` 即可加载。

### 从源码安装

如果使用本地源码，在仓库根目录执行：

```bash
npm ci
npm run typecheck
npm test
```

可用 `pi install .` 安装当前源码，新开或重新加载 Pi 会话后生效；也可显式加载扩展和随包 Skill：

```bash
pi --extension . \
  --skill ./skills/agent-coordination/SKILL.md
```

## 首次使用

不要单独加载 `src/child-extension.ts`，它只供受控子进程启动。新 root session **先完成一轮正常对话**，再创建 Agent：Pi 首个 assistant 前可能只缓冲会话记录，此时插件返回 `PERSISTENCE_UNAVAILABLE`，不会启动子进程。不通过伪造 assistant、手写 session 或 `--no-session` 绕过此门槛。

示例请求：

> 用 agent_create 创建名为“README 检查”的子 Agent，cwd 指向目标目录，message 请它只读检查 README，并用 agent_send 向父 Agent 报告结果。保存返回的 agentId。

## 十个工具（root 另有一个）

每个 Agent 都有下面这十个工具。**root** 另有 `agent_peers`，见 [Peer root](#peer-root同机互通)；child 永远不注册它。

| 工具 | 行为 |
| --- | --- |
| `agent_create({name,forkId?,cwd?,profile?,model?,thinking?,message?,expectsReply?,replyWithinMs?})` | name 必填，不要求唯一；省略 `cwd` 继承调用者的工作目录；原生 session 名设为 `subagent: <name>`，注册表仍保存纯名。同一个 profile 可创建多个不同 name 的 Agent。省略 message 创建空闲 Agent、不调用模型。可选 profile 提供模型、思考强度与系统提示；显式 model/thinking 覆盖 profile，message 是初始任务消息、不覆盖 profile 提示。模型/思考强度在创建时继承调用者快照；之后只能由祖先通过 `agent_config` 修改。初始消息交付任务时应设置 `expectsReply`——子级静默停住时，它的 Watchdog 是唯一会提醒你的信号；`replyWithinMs` 缺省为 20 分钟。 |
| `agent_profiles({name?})` | 只读列出 Pi 的 `.pi/agents` 与 `.agents/agents` 目录中发现 profile 的元信息：name、description、model、thinking。把列出的 name 作为 `agent_create` 的 `profile`，或作为 `name` 读取该 profile 当前的磁盘定义（含 prompt 与 path） |
| `agent_send({agentId,text,delivery?,expectsReply?,replyToMessageId?,replyWithinMs?})` | 工作、问题、回复、报告都用普通消息。`steer` 用于晚到即失效的消息（纠正方向、补充约束），在接收方下一个安全边界送达；默认 `followUp` 用于下一回合的消息，等接收方整个回合结束，长回合会无限期推迟它。模型看到的结果末尾附一句陈述性的 `summary`，说明投递结果；TUI 卡片则显示更简洁的给人看的状态。发给后代且未读时，发送结果还会附 `recipient`（`state`、`activity`、`toolName`、`activityForMs`），接收方卡在某个长时间工具调用里时，从发送结果就能看出来。只带工具名，参数仍需 `agent_status`/`agent_read` 查看；向上或发给 peer 的消息不附快照。设置 `expectsReply` 后按消息创建独立 Watchdog；`replyWithinMs` 为 1 分钟–24 小时，缺省 20 分钟。进度报告不带 `replyToMessageId`；最终回复带上请求的 `messageId`，只解除对应请求。上下行方向都适用；Watchdog 只告警和自动续期，不中断或杀死接收方。 |
| `agent_read({agentId,types?,limit?,page?,order?})` | 立即分页读取自己或后代的可见原生历史；类型为 user/assistant/agent_message/tool_call/tool_result/event，无 wait 参数。排序与翻页独立：`order` 排序合并时间线（默认 newest，页 1 从最新活动开始；oldest 按时间正序），`page` 在该序列上翻页；重新读页 1 即可看到新增条目（含投递状态更新）。注入的 delivery receipt、turn error、runtime fault、watchdog 告警以 `event` 条目出现 |
| `agent_list({recursive?,states?,excludeStates?,limit?,page?,order?})` | self/直接 parent 固定头部，children/descendants 按创建时间排序分页（默认 newest，`order: "oldest"` 反转）；可选 `states` 只保留给定生命周期状态，`excludeStates` 在分页前先排除这些状态，两者默认都不筛选、都作用于候选集合，因此页码不会被空页打断；self/parent 始终返回；`total` 报告过滤后的集合大小；保留已退出记录 |
| `agent_status({agentId,detail?})` | 执行观察，不是工作成功或业务结果；另报告 `pendingInbound`，即目标尚未读取的排队消息数。默认输出有界，省略冻结的 profile prompt；`detail: true` 返回完整记录 |
| `agent_interrupt({agentId})` | 暂停后代的当前回合，保留进程、会话、后代与排队输入。排队消息留在原生队列里**不会丢**，但 agent 中断后**不会自动消化**，停在 `idle` 直到下一条消息把它唤醒，届时队列里的消息一起被投递处理。因为它要等子 Agent 变为 idle，所以会在队列排空后才返回；排队回合很长时可能超过 RPC 超时，此时报 `PI_SUBAGENT_ABORT_PENDING`（已请求暂停、完成情况未确认，用 `agent_status` 查看），而不是报失败。不撤销已发生副作用 |
| `agent_close({agentId})` | 关闭指定后代整棵子树，逐进程确认退出，保留历史。调用者名下指向该子树、且已读取的消息会取消完成等待；未读消息由生命周期清理丢弃 |
| `agent_resume({agentId})` | 显式重开 closed 后代，沿用 ID/session/config，不启动模型回合；closed 祖先须先重开 |
| `agent_config({agentId,model?,thinking?})` | 修改严格后代的 model 和/或 thinking；open 立即生效，stopped 在下次唤醒时使用。至少提供一个字段，不启动模型回合。Pi 可能按目标模型能力 clamp thinking，实际回读值会被保留 |

生命周期 `starting/open/closing/stopped/closed/unknown` 与活动 `idle/generating/tool/compacting/retrying/unknown` 分开。**idle 不代表工作成功**，普通 assistant 答案可用 read 读取。设置 `expectsReply` 的消息会在任意方向创建独立回复 Watchdog；不带 `replyToMessageId` 的进度消息不会解除它，最终报告带上请求 ID 才会完成对应请求。超时只向发送方推送告警并自动更新 `replyDueAt`，不改变生命周期、不操作进程。设了 profile 的 Agent，`agent_list` 与默认 `agent_status` 只显示 profile 名；`agent_status` 加 `detail` 返回创建时冻结的快照，它可能与 `agent_profiles` 读到的当前 profile 文件不同。

身份提示统一为英文两行 `Your Agent ID: <id>`、`Parent Agent ID: <id or null>`；设置 profile 时追加第三行 `Agent Profile: <name>`。只包含这些标识，消息正文保持原样。root 每回合在 `before_agent_start` 追加身份；全新 child 启动时通过 `--append-system-prompt <file>` 先注入身份信息和引导读取 bundled `agent-coordination` Skill 的简短提示，再注入可选的 profile 名称与 prompt，因为消息触发的回合不会触发 `before_agent_start`。可见来信是 `[From Agent <sender-id>]` 加正文；sender 由认证运行时确定，不由模型填写。Message ID、投递状态等保留在结构化收据/查询中。通过 `forkId` 创建的 child 仅在追加的 fork 消息中获取新身份，不在启动时的 system 附加内容中重复注入；Pi 正常的 prompt/tool 更新仍以追加方式进行。

## Agent profile

`agent_create` 和 `agent_config` 均支持 `thinking: ""` 表示不显式覆盖思考强度，即使 provider 要求填满所有字段也可使用。创建时仍按显式级别、profile、同一最终模型下的调用者级别依次取值，否则由 Pi 选择模型默认值。配置时不指定 thinking（并非重置为父级或默认值）；仍须提供实际的 model 或 thinking 配置。`off` 是显式级别，不表示省略。

profile 可选且只读。使用 Pi 自己的资源目录与标准 agent markdown 格式（YAML frontmatter + body），只适配 **name（仅作选择键）、model、thinking、prompt** 的元信息，其余字段忽略。

| 作用域 | Pi 目录 |
| --- | --- |
| 项目 | `<cwd>/.pi/agents/**/*.md`，以及从 `<cwd>` 向上到 git root 的 `.agents/agents/**/*.md` |
| 用户 | Pi 的 agent dir 下 `agents/**/*.md`（默认 `~/.pi/agent/agents/**/*.md`，跟随 `PI_CODING_AGENT_DIR`），以及 `~/.agents/agents/**/*.md` |

frontmatter 用 `name`（必填）、`description`、`model`、`thinking`，body 作为 prompt。优先级：项目 > 用户，`.pi` > `.agents`，更近的祖先 > 更远的祖先。model 只在写法为 `provider/id` 时生效，`sonnet` 之类别名忽略并改用调用者快照；thinking 只在是 Pi 支持的级别时生效。child 在启动时通过 `--append-system-prompt <file>` 先获取固定的身份信息和 coordination Skill 引导，再获取可选的 profile 名称与 prompt；profile prompt 上限 32 KiB，因此消息触发的回合也能生效。profile 的 name 只是选择键：`agent_create` 始终需要自己的 name，一个 profile 可以创建多个 Agent。解析出的 model、thinking、prompt 冻结在 Agent 记录上，resume 不会重读已修改或删除的 profile 文件。profile 是配置，不是沙箱。不传 `profile` 时，child 仍会收到身份信息和 coordination Skill 引导提示。

## Peer root（同机互通）

同一台机器上的多个 root Pi 会话可以互相发现并发消息。**只有 root 具备此能力**：child 没有 `agent_peers`，child 的 `agent_send` 仍只能到祖先和后代，peer 的 ID 对它是 `AGENT_NOT_FOUND`。peer 不是 Agent：不会出现在 `agent_list`、Agents 树或生命周期控制里，对它调用 `agent_read`、`agent_status`、`agent_interrupt`、`agent_close`、`agent_resume`、`agent_config` 均返回 `AGENT_NOT_FOUND`。

| 工具 | 行为 |
| --- | --- |
| `agent_peers({})` | 仅 root。列出本机其他 root：`agentId`、`name`、`cwd`、`pid`、`ready`、`activity`、`model`。逐个现连 socket 探测，已死或陈旧的不列出。 |
| `agent_send` | 参数不变。`agentId` 不在本树但对应一个在线 peer root 时，发给该 root，语义相同：`followUp`/`steer`、读确认、delivery receipt、`expectsReply`、`replyToMessageId`、回复 Watchdog。未知 ID 仍返回 `AGENT_NOT_FOUND`；见过但已离线的 peer 记录一次 `PEER_OFFLINE` 的 `failed` 发送。 |

实现不引入 daemon 和第二份数据库：

- **发现与传输复用每个 root 已有的 socket**（`<tmpdir>/pi-subagent/<rootSessionId>.sock`）。连接的第一帧决定角色：`hello` 是 child 认证（不变），`peer_*` 是没有 Agent 身份的单请求 peer 连接。已认证 child 连接上出现 `peer_*` 会断开该连接。`agent_peers` 扫目录并用 `peer_info` 探测，socket 文件名必须与应答一致。
- **每个 root 在自己的注册表里各存一份消息**，`messageId` 相同：发送方是 outbound，接收方是 inbound。对端记录在 `peer` 字段里，不是 Agent。投递状态、读时间、回复和 restore 全部复用普通消息路径。
- **已读回执自动产生。** 接收方会话读到消息时，插件自动回发 `peer_delivered`，进程存活期内重试。若回执全部丢失，对方带 `replyToMessageId` 的回复本身就是已读证据，会清除发送方的 Watchdog。
- **只有发送方计时。** 接收方保留 `expectsReply` 但不告警；接收方离线时发送方的 Watchdog 仍会触发。
- **一个收件箱。** peer 来信与 child 来信一起排队、合批、展示，标为 `<name> · peer`。仅有 root 且有待读邮件时，`Self` 行显示 `↓N` 徽标，点击或按 `m` 打开 Message Box。
- **安全约束：** 仅当 `<tmpdir>/pi-subagent/` 是属主为你、无 group/other 权限的真实目录时才启用 peer（否则 `PEER_DIRECTORY_UNSAFE`）。接收方按自称发送者限流（20 条/分钟）并设全局上限（60 条/分钟）。设置 `PI_SUBAGENT_PEERS=0` 关闭：root 不再应答，也不可被发现。

**这不是安全边界。** peer 的名称和工作目录是自称的，同一用户的任何进程（包括 child 里跑的命令）都能说 socket 协议。child 隔离只针对官方工具和已认证的 child 通道。peer 的消息是另一个会话的请求，绝不是用户授权；它还是额外的提示注入面，信封标注 `origin: peer root (claimed)`。写入过 peer 消息的会话无法被旧版本插件恢复。

## TUI 查看

TUI 固定文案使用简短英文，Agent 名称与消息正文保持原样。常驻 `Agents` 卡片与 `/agents` 共用同一个关系树组件，按注册表顺序展示，包含后代。常驻卡片使用五行可滚动视口，不再显示 `+ N more`；`/agents` 是更大的版本，并提供键盘导航和筛选。当前 Agent 尚未注册或筛选后没有关系可展示时，常驻卡片隐藏。名称仅在重名时附短 ID；`Self` 始终指当前会话。live 默认隐藏 closed，历史 fork 默认不筛选。

`Self` 是关系位置标记：不显示模型、状态，也没有详情面板，点击或按 Enter 不会打开任何东西。唯一的例外是它自己的收件箱：有待读邮件（来自 child、父级或 peer root）时，该行带 `↓N` 徽标，点击徽标或按 `m` 打开 Message Box。只有 root 但有待读邮件时，常驻卡片也会显示，否则邮件没有入口。其他 Agent 始终只占一行：名称、模型/thinking、生命周期/活动、当前工具名或不超过 10 个字的公开文本预览、状态持续时间、接收方回复 Watchdog 最近期限（`WD`，多个为 `WD×N`）和入向队列数。窄屏优先裁剪细节。工具信息使用紧凑形式展示，包括 Bash 命令；隐藏推理仍不展示。公开文本预览只暂存内存，每秒刷新，不逐 token 持久化。历史视图不显示实时计时，缺少状态起始时间的旧记录不猜测耗时。紧凑卡片隐藏 filter 标签与操作，`/agents` 保留筛选。

Pi fullscreen 模式（`pi --tui-mode fullscreen`）下，鼠标放在卡片上滚动浏览，点击 Agent 直接进入详情。点击 `↓N` 打开 **Message Box**，以 Pi 风格卡片展示来源、投递方式和完整 Markdown 正文；消息 ID、时间与端点 ID 默认隐藏，按 `e` 展开。队列同时覆盖 Message Box 缓冲窗口与原生队列中的 accepted 入向消息，读取或丢弃后自动更新。徽标在忙碌时为 dim，idle 时为 warning。常驻卡片不抢编辑器键盘焦点。regular 模式的鼠标与滚动仍归终端管理，常驻卡片不可交互，只提示 `/agents to view all`，不显示点击/滚动操作；先打开 `/agents`，再用方向键、Enter 和 `m` 查看，嵌套关系区通过 Tab 进入键盘导航。

来信与发送共用方向、收据和正文布局，不重复调用/结果；来信使用 Pi 原生消息卡片背景；其他工具使用专用模板。主对话中的长消息和工具结果使用 Pi 展开键查看，默认 `Ctrl+O`。

输入 `/agents` 打开只读关系树。每行显示一个当前状态；`↑↓` 选择，`←→` 折叠或在父子间移动，`f` 打开状态筛选，`Esc` 关闭。按 `Enter` 或点击行会叠加详情面板；`m` 打开选中 Agent 的 Message Box：

- 上半部分是基础信息：名称与状态、ID、模型、思考等级、Profile、父子关系、Cwd，以及存在的退出原因与最近回合错误。
- 下半部分按时间顺序展示对话，打开时锚定最新。user/assistant 文本复用 Pi 原生消息组件；工具调用与结果复用 `ToolExecutionComponent`，bash/read/write/edit/find/grep/ls 使用原生 renderer，协调工具使用本扩展模板，未知工具使用通用卡片。edit diff 只来自已记录结果，不读取当前文件重新计算。原有历史截断和 hidden reasoning 排除规则不变。
- 终端至少 28 行且剩余空间足够时，详情下方嵌入同款 Agents 视口，展示被查看 Agent 及其后代。点击可继续进入详情，Tab 可切换到该区域进行键盘浏览，Esc 返回上一层。这是组件复用，不是子 Agent TUI 镜像；不重放第三方插件的 widget、footer、overlay 或自定义 renderer。
- `↑↓` 逐行滚动，`PageUp/PageDown` 翻页，`Home/End` 跳到最早/最新，`e` 展开技术字段与工具 payload，`m` 查看排队消息，`r` 立即重读；也可点击 `Inbound` 行查看队列，滚轮滚动对话；滚动到顶部会自动回填上一页。`Esc` 返回树，再次按下关闭。Pi 的 regular TUI 模式下 `PageUp/PageDown` 可能被终端自身滚动缓冲或 tmux copy-mode 截走，此时用 `↑↓` 滚动。
- 列表严格只读：不能编辑、发送或操作生命周期。投递状态更新折叠为同一行消息，活动心跳不进入对话，生命周期里程碑保留。
- Agent 工作时面板自动刷新。贴底时新消息自动跟随；向上滚动后位置不变，状态行显示 `↓ N new`。

`f` 在树下方打开筛选面板，每个生命周期状态一行三态：`any / only / hide`。空格或回车循环当前行，`x` 清空全部，`Esc` 回到树。语义与 `agent_list` 的 `states`、`excludeStates` 一致：`only` 选择状态，`hide` 排除状态，单行不会同时表达两者。live 会话默认 `hide closed`，fork 默认不筛选，因为它可能整树都已关闭。标题始终显示当前筛选（`filter · hide closed`、`filter · all`）。

筛选只裁剪关系树。自身不匹配、但仍有可见后代的节点以 dim 作为结构行保留，因此 `only` 筛选不会让匹配项失去上下文；折叠只隐藏后代，不会整棵拿走有匹配的子树。改变筛选条件时，选中项迁移到自身、最近的匹配祖先或首个可见匹配行，所以树里看到的就是筛选结果；而节点自身发生状态变化时，选中项不会被抽走，直到你移开。无匹配时树显示 `No agents match the filter · f to change`。筛选随查看器打开存在，不落盘，也不影响工具调用。

导航键遵循 Pi 的键位配置，界面显示实际绑定。选中 child 只是查看，不切换会话、不唤醒 Agent，也不改变模型上下文。工具结果保留调用时快照，实时状态看概览和查看器；空闲不代表成功，已读不代表工作完成。fork 标注历史只读。

对话按需分页读取；只有正在工作的 Agent 才轮询，且用文件 mtime/size 与注册表条数门控。原生读取仍会读整个文件，内容截断限制不变。

对话按需分页读取，不自动轮询历史文件；原生读取仍有整文件读取成本和内容截断边界。实现及实机验收见 [TUI 验证记录](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/tui.md)。

## RPC 宿主状态（T3 Code）

RPC 模式下，root 通过 Pi 的 `setStatus()` 桥接发布纯文本 `pi-subagent` 状态，T3 Code 会在 Pi 状态区展示，例如：

```text
Pi · Agents: 3 total (2 active, 1 idle) | Replies: 1 pending
```

摘要包含当前树中所有未关闭的后代，不计 root 和其他 peer 会话。`Agents` 在状态混合时显示总数，括号内按互斥的活动/生命周期状态分解；只有一种状态时省略重复总数，例如 `Agents: 2 active` 或 `Agents: 3 idle | Replies: 1 pending`。独立的 `Replies` 分组按未结束的回复请求数计数，不是额外的 Agent；同一个 Agent 可以有多个请求，上下行请求均包含在内，完成、取消、丢弃或失败后不再计入。出现时，`Error history: 1 agent`（多个时为 `N agents`）表示保留有回合/运行时错误记录的 Agent 数，不一定是当前仍在失败，也不是额外的 Agent。回复请求和错误记录计数为零时省略对应分组。idle 不等于工作完成，stopped 和 unknown 单独标记。

状态由事件驱动，合并短时更新并去重，root 空闲时也会更新。没有可显示的后代、会话退出或切换时清除；历史 fork、print 和 JSON 模式不发布实时状态。TUI 和 RPC 视图共用只读的执行状态分类与待回复投影，root 扩展事件和 child RPC 事件共用活动映射；宿主适配器保持独立，原有 TUI 关系树不变。这是状态摘要，不是 T3 任务卡片、子线程或可展开关系树，不要求工具改名或修改 T3。

在 T3 Code 宿主下（RPC 模式且存在 `T3CODE_THREAD_ID`），root 还会运行一套独立于 `replyWithinMs` Watchdog 的事件驱动 20 分钟闲置保活（`pi-subagent-t3-keepalive`），避免在后代仍在工作时因 root 闲置满 30 分钟被 T3 回收导致子代理 `parent_exit`。仅当树中至少有一个未关闭后代处于活跃态（`generating`、`tool`、`compacting`、`retrying`、`starting`、`closing`），或处于 `open` 且名下仍有未结清树内 `expectsReply` 待回复请求（例如 `open` + `idle` 正在等待后台 tmux 任务）时才会保活；无待回复义务的 `open` + `idle` 后代、`stopped`/`closed`/`unknown` 后代、由 root 欠子代理回复的上行请求、外部 peer 请求以及历史 fork 均不会触发保活。同进程 reload 会保留既有闲置计时起点。

## 跨会话 fork

通过 `agent-history` skill 读取历史 session 时，可从 root registry 发现其子 Agent ID 和 session 路径。已有成果够用就直接阅读；需要继续推理时创建自己的 child：

```ts
agent_create({ name: "继续调查", forkId: "历史-agent-完整-id", message: "基于已有发现验证剩余问题。" })
```

`forkId` 接受完整 Agent ID 或原生 Pi session ID，来源不限当前项目或树。在当前 session 目录及 Pi session 存储中查找（遵循 `PI_CODING_AGENT_DIR`）：Pi 时间戳文件名用于按 ID 定位，并校验匹配文件的 header；非标准文件名回退到 header 扫描。旧 Agent ID 通过 registry 路径解析，但目标 `.jsonl` 必须位于上述搜索目录内。发现冲突时会报错；这些位置之外的文件无法仅凭 ID 发现。文件名快路径依赖 Pi 的时间戳/ID 命名约定，因此复制或改名后仍呈时间戳格式、但 header ID 与文件名后缀不一致的文件可能不会参与歧义检查。

新 child 使用新 Agent/session ID，父节点是当前调用者；header 关联新父节点，`agent_status` 的 `fork` 字段保留来源 ID、session 路径和 leaf。继承的消息、system message、分支和压缩 checkpoint 均不改写；仅在历史之后、新任务之前追加一条 `pi-subagent-fork` 身份变更说明，包含新的 `Your Agent ID` 和 `Parent Agent ID`。旧消息不是待执行任务或待回复请求；旧队列、watchdog、进程和后代控制权不继承。其他创建参数沿用原有语义，省略 `message` 不启动模型回合。

fork 快照已持久化的历史，不唤醒或修改来源。遇到未写完整的 JSONL 或未配对工具调用时报错，可在来源到达安全边界后重试。要求原生 v3 session，不自动迁移源文件。不回滚共享文件，也不保证 provider 缓存命中。这与原生 `/fork` 打开旧树只读视图不同。

## 恢复与边界

用 Pi 原生会话选择器重新打开原 root session。恢复/list 不启动 child；向 stopped 目标发新消息才逐层懒唤醒必要祖先及目标，沿用原 ID/session/config，祖先没有额外模型回合。closed 不可通过 send 自动复活，unknown 不允许重复 spawn。原生 Pi session fork 是历史只读视图，不接管原树；`agent_create({ forkId })` 则在调用者树中创建独立的新 child。

- 消息状态：`accepted` = 已发送入队、未读（唯一非终态）；`delivered` = 接收方会话已 flush（读取确认）；`dropped` = 接收方在读之前结束（close/exit）；`failed` = 硬失败（传输/拒绝）；`unknown` = 重启恢复或无法判定。send 最多等待 ~5s：窗口内读到返回 `delivered`，否则返回 `accepted`；硬失败 `failed` 同样内联返回。之后只有 `delivered` / `dropped` 会通过一条会唤醒发送方的投递回执系统消息送达（message id + 发送方 → 接收方 + outcome，不含正文）。只有 `unknown` 不自动重放，必须 inspect。
- 接收方将相同 delivery 的消息合并为一条原生批次消息，统一 `triggerTurn:true`。每条保留发送者、message ID 与回复关联；原生消费后逐条确认，UI 仍展示独立卡片。steer 立即单独注入，不提升已缓存的 followUp。仅写入历史不算投递；旧遗留未确认消息不自动重发或伪造已读。
- 每个 child 就是 Pi 原生 session：id 与 `<timestamp>_<sessionId>.jsonl` 文件名都由 Pi 分配，位于 root session 目录；child `agentId` 就是这个 session id。header 的 `parentSession` 指向直接父 Agent 的 session 文件，因此 `/resume` 里子会话缩进挂在父会话下，原生 session 名为 `subagent: <name>`。这意味着子会话会出现在 session picker 与 `pi -c` 中；直接打开子会话是只读的——root 入口检测到 `parentSession` 就不会接管该 session。若子会话文件被删除后又被裸 append 重建（无 header），启动会以 `PI_SUBAGENT_CHILD_SESSION_INVALID` 拒绝复用。改动前创建的子会话保留它当时的 Pi session id 与旧路径；记录的 session 路径才是权威，因此 session id 不同不会阻止恢复，旧 child 仍可启动。启动时生成的 `<child>.system.md` 在旁边；注册表仍是 root 原生 custom entries，owner 标记在 root session 文件旁。
- 唯一注册表是 root Pi 原生 custom entries；每个 child 用自己的 Pi 原生 session，不建第二数据库/关系日志。旧 v1 只读投影 Agent/Message；Task 历史不执行、不转成新消息，不迁移改写旧文件。
- 任何父进程退出都要求全部后代退出。使用 core close、native RPC disconnect 与 child 自身 watchdog，无 reaper/guardian/daemon。严格生命周期测试失败就停止报告，不手动补杀冒充通过。
- 子进程是与父同权的完整 Pi 会话：按同样的项目信任规则加载全部扩展、skills、prompt 模板、主题和项目上下文，并叠加受控 child 扩展与 bundled Skill；除非通过 `forkId` 显式指定，否则不复制父对话。这不是文件系统或权限沙箱，子 Agent 仍具有宿主用户权限。
- 读取排除 hidden reasoning、原始 RPC/认证数据与 token stream；可见工具输出仍可能包含使用者自己打印的敏感文本，不能当作通用脱敏器。单页最多 100 条并截断内容；目前仍整文件读取原生历史。
- Agent 和 Message 不设历史累计数量上限，已关闭 Agent 与旧消息不会阻止新增或恢复，也不自动删除历史。输入大小校验和查询分页保留；历史量很大时，内存占用及恢复/读取耗时仍会增长。
- child 工具的 AbortSignal 只取消本地桥接等待，不撤销 root 已接受的操作。先查询收据/历史，不盲目重试。
- 生命周期持久化失败后 manager 拒绝继续协调，但仍尝试清理全部已拥有进程；不能宣称状态记录已经更新。
- 同 root 的 owner 标记独占创建，正常关闭释放。崩溃后可能残留 `<root-session-file>.pi-subagent-owner`；遇到 `ROOT_OWNER_CONFLICT`，须确认原 owner/全部后代退出且无其它 owner，再由用户明确处理该单个标记。不要批量删除标记或 native sessions。
- 原生 append 无 fsync/跨文件事务；不承诺掉电耐久、exactly-once 或模型必定遵循消息。

## 文档与验证

本地验证证据、原生会话和运行日志保留在 Git 忽略的 `.local/` 下，不随仓库分发。文档中的路径使用仓库相对路径或明确的占位符，不记录个人主目录、设备挂载路径、凭证或其它项目的本机配置。

- [需求](https://github.com/ttttmr/pi-subagent/blob/main/docs/requirements.md) · [设计](https://github.com/ttttmr/pi-subagent/blob/main/docs/design.md) · [实施计划](https://github.com/ttttmr/pi-subagent/blob/main/docs/remove-task-plan.md) · [验证路线](https://github.com/ttttmr/pi-subagent/blob/main/docs/roadmap.md)
- [当前实施索引](https://github.com/ttttmr/pi-subagent/blob/main/docs/implementation-plan.md) · [TUI 设计与实施记录](https://github.com/ttttmr/pi-subagent/blob/main/docs/tui-plan.md) · [Pi 接口调研](https://github.com/ttttmr/pi-subagent/blob/main/docs/pi-research.md) · [外部方案研究](https://github.com/ttttmr/pi-subagent/blob/main/docs/research/comparison.md)
- [新版验证与自审](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/agent-only.md) · [Agent profile 验证](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/profiles.md) · [旧版验证记录（历史）](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/implementation.md)

本项目真实模型测试只允许 **`openai-codex/gpt-5.6-luna` / `high`**，核对原生实际元数据，最多同时 R/A/C 三个主体，不回退其它模型。该约束仅用于项目验证，不硬编码最终用户模型默认。

## 许可证

[MIT](LICENSE)
