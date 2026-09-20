# pi-subagent

[English](README.md) | 简体中文

为 Pi 提供持续存在的子 Agent、双向消息、独立上下文和嵌套协作。只有 **Agent 与 Message**，没有任务状态机、结果提交接口、工作流/审批框架或权限策略。可选的 **agent profile** 只提供模型、思考强度和系统提示，是配置，不是角色或权限边界。

Agent-only 与只读 TUI 已实现：类型检查及 200 项确定性/原生无模型测试通过；新版真实模型验证覆盖直连通信、恢复、旧格式兼容、生命周期控制和 agent profile，详见[验证记录](docs/validation/agent-only.md)。Linux 与四进程兄弟组合尚未实测。

## 使用

要求 Node.js ≥ 22.19、Pi 和可用模型认证。验证基线为 Pi 0.85.1、macOS。尚未发布到 npm。以下命令从仓库根目录执行：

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

不要单独加载 `src/child-extension.ts`，它只供受控子进程启动。新 root session **先完成一轮正常对话**，再创建 Agent：Pi 首个 assistant 前可能只缓冲会话记录，此时插件返回 `PERSISTENCE_UNAVAILABLE`，不会启动子进程。不通过伪造 assistant、手写 session 或 `--no-session` 绕过此门槛。

示例请求：

> 用 agent_create 创建名为“README 检查”的子 Agent，cwd 指向目标目录，message 请它只读检查 README，并用 agent_send 向父 Agent 报告结果。保存返回的 agentId。

## 十个工具

| 工具 | 行为 |
| --- | --- |
| `agent_create({name,cwd?,profile?,model?,thinking?,message?,doneWithinMs?})` | name 必填，不要求唯一；省略 `cwd` 继承调用者的工作目录；原生 session 名设为 `subagent: <name>`，注册表仍保存纯名。同一个 profile 可创建多个不同 name 的 Agent。省略 message 创建空闲 Agent、不调用模型。可选 profile 提供模型、思考强度与系统提示；显式 model/thinking 覆盖 profile，message 是初始任务消息、不覆盖 profile 提示。模型/思考强度在创建时继承调用者快照；之后只能由祖先通过 `agent_config` 修改。`doneWithinMs` 限定初始父→后代委派的完成时限（见 `agent_send`）；活动 Watchdog 按向下发送方→接收方的有向边各自维护 |
| `agent_profiles({name?})` | 只读列出 Pi 的 `.pi/agents` 与 `.agents/agents` 目录中发现 profile 的元信息：name、description、model、thinking。把列出的 name 作为 `agent_create` 的 `profile`，或作为 `name` 读取该 profile 当前的磁盘定义（含 prompt 与 path） |
| `agent_send({agentId,text,delivery?,doneWithinMs?})` | 工作、问题、回复、报告都用普通消息。`steer` 在接收方下一个安全边界送达；默认 `followUp` 等接收方整个回合结束，长回合会无限期推迟它。最多等 ~5s 读取确认，并报告 `readState`：`read`、`queued`（接收方忙，消息排在它的回合后）或 `unconfirmed`（接收方空闲却没冲刷）。`doneWithinMs` 限定父→后代委派等待回复的时限（1 分钟–24 小时，默认 30 分钟）：接收方读消息后向你发回任何消息即解除——只有回合结束不算数，因为它可能正空闲等待自己的 subagent。超时未收到回复则向发送方推 watchdog 告警，附证据（仍未读 / 已读未回），随后自动把同一发送方→接收方的 Watchdog 延长一个相同周期；同一有向边的新消息会覆盖旧 Watchdog，不同发送方互不影响。子→父的结果报告只负责投递，不启动 Watchdog。它不中断也不杀死接收方 |
| `agent_read({agentId,types?,limit?,page?,order?})` | 立即分页读取自己或后代的可见原生历史；类型为 user/assistant/agent_message/tool_call/tool_result/event，无 wait 参数。排序与翻页独立：`order` 排序合并时间线（默认 newest，页 1 从最新活动开始；oldest 按时间正序），`page` 在该序列上翻页；重新读页 1 即可看到新增条目（含投递状态更新）。注入的 delivery receipt、turn error、runtime fault、watchdog 告警以 `event` 条目出现 |
| `agent_list({recursive?,states?,excludeStates?,limit?,page?,order?})` | self/直接 parent 固定头部，children/descendants 按创建时间排序分页（默认 newest，`order: "oldest"` 反转）；可选 `states` 只保留给定生命周期状态，`excludeStates` 在分页前先排除这些状态，两者默认都不筛选、都作用于候选集合，因此页码不会被空页打断；self/parent 始终返回；`total` 报告过滤后的集合大小；保留已退出记录 |
| `agent_status({agentId,detail?})` | 执行观察，不是工作成功或业务结果；另报告 `pendingInbound`，即目标尚未读取的排队消息数。默认输出有界，省略冻结的 profile prompt；`detail: true` 返回完整记录 |
| `agent_interrupt({agentId})` | 暂停后代的当前回合，保留进程、会话、后代与排队输入。排队消息仍可读，被中断的 Agent 之后仍能读到已发给它的内容，并接着执行那个排队回合。因为它要等子 Agent 变为 idle，所以会在队列排空后才返回；排队回合很长时可能超过 RPC 超时，此时报 `PI_SUBAGENT_ABORT_PENDING`（已请求暂停、完成情况未确认，用 `agent_status` 查看），而不是报失败。不撤销已发生副作用 |
| `agent_close({agentId})` | 关闭指定后代整棵子树，逐进程确认退出，保留历史。调用者名下指向该子树、且已读取的消息会取消完成等待；未读消息由生命周期清理丢弃 |
| `agent_resume({agentId})` | 显式重开 closed 后代，沿用 ID/session/config，不启动模型回合；closed 祖先须先重开 |
| `agent_config({agentId,model?,thinking?})` | 修改严格后代的 model 和/或 thinking；open 立即生效，stopped 在下次唤醒时使用。至少提供一个字段，不启动模型回合。Pi 可能按目标模型能力 clamp thinking，实际回读值会被保留 |

生命周期 `starting/open/closing/stopped/closed/unknown` 与活动 `idle/generating/tool/compacting/retrying/unknown` 分开。**idle 不代表工作成功**，普通 assistant 答案可用 read 读取；子 Agent 应按 Skill 主动发消息向父 Agent 报告结果或阻塞。当子级 settle 的回合以模型/provider 错误结束时（自动重试耗尽后的 `fetch failed` 等），父级会话会收到一条 turn-error 系统消息（带唤醒触发），包含子级 ID、错误原因和时间戳；`agent_status` 也会以 `lastTurnError` 字段暴露同一原因。可由程序确定的运行时/协议故障会产生 runtime-fault 系统消息并持久化为 `lastRuntimeFault`。行为策略告警是另一类：每条父→后代委派消息都带完成上限（`doneWithinMs`，默认 30 分钟，按任务逐条设置），收到接收方回信或调用者显式关闭目标子树即解除；后者会为调用者名下已读取的消息持久化 `completionCancelledAt`。子→父的结果报告只做投递，不启动完成 Watchdog。超期未收到回复向发送方推 watchdog 系统消息，并自动推进该有向边的 deadline；消息持久化 `deadlineAt`、`deadlineAlertedAt` 与告警次数，不改变任何生命周期状态。设了 profile 的 Agent，`agent_list` 与默认 `agent_status` 只显示 profile 名；`agent_status` 加 `detail` 返回创建时冻结的快照，它可能与 `agent_profiles` 读到的当前 profile 文件不同。

身份提示统一为英文两行 `Your Agent ID: <id>`、`Parent Agent ID: <id or null>`；设置 profile 时追加第三行 `Agent Profile: <name>`。只包含这些标识，消息正文保持原样。root 每回合在 `before_agent_start` 追加身份；child 启动时通过 `--append-system-prompt <file>` 先注入身份信息和引导读取 bundled `agent-coordination` Skill 的简短提示，再注入可选的 profile 名称与 prompt，因为消息触发的回合不会触发 `before_agent_start`。可见来信是 `[From Agent <sender-id>]` 加正文；sender 由认证运行时确定，不由模型填写。Message ID、投递状态等保留在结构化收据/查询中。

## Agent profile

profile 可选且只读。使用 Pi 自己的资源目录与标准 agent markdown 格式（YAML frontmatter + body），只适配 **name（仅作选择键）、model、thinking、prompt** 的元信息，其余字段忽略。

| 作用域 | Pi 目录 |
| --- | --- |
| 项目 | `<cwd>/.pi/agents/**/*.md`，以及从 `<cwd>` 向上到 git root 的 `.agents/agents/**/*.md` |
| 用户 | Pi 的 agent dir 下 `agents/**/*.md`（默认 `~/.pi/agent/agents/**/*.md`，跟随 `PI_CODING_AGENT_DIR`），以及 `~/.agents/agents/**/*.md` |

frontmatter 用 `name`（必填）、`description`、`model`、`thinking`，body 作为 prompt。优先级：项目 > 用户，`.pi` > `.agents`，更近的祖先 > 更远的祖先。model 只在写法为 `provider/id` 时生效，`sonnet` 之类别名忽略并改用调用者快照；thinking 只在是 Pi 支持的级别时生效。child 在启动时通过 `--append-system-prompt <file>` 先获取固定的身份信息和 coordination Skill 引导，再获取可选的 profile 名称与 prompt；profile prompt 上限 32 KiB，因此消息触发的回合也能生效。profile 的 name 只是选择键：`agent_create` 始终需要自己的 name，一个 profile 可以创建多个 Agent。解析出的 model、thinking、prompt 冻结在 Agent 记录上，resume 不会重读已修改或删除的 profile 文件。profile 是配置，不是沙箱。不传 `profile` 时，child 仍会收到身份信息和 coordination Skill 引导提示。

## TUI 查看

TUI 固定文案使用简短英文，Agent 名称与消息正文保持原样。当前 Agent 没有父级、也没有子级时，输入框上方不展示概览，尚未注册时也不显示占位提示。有关系时只显示直接父级、`Self` 和直属子级，不显示孙级或入口提示。其他 Agent 仅显示名称，同名才附短 ID；每项只显示一个当前状态，后台自动刷新。活跃子级（starting、generating、tool、compacting、retrying、closing）排在前面，其余排在后面；组内按创建时间从新到旧排列。概览使用带 `Agents` 标题的边框，与历史对话分隔。最多展示五个子级，超出显示 `+ N more`，含父级、Self 和边框最多十行。closed 子级不显示，避免已结束的节点挤占活跃子级的名额；stopped 仍显示，因为新消息可以唤醒它。行尾的 `↓N` 徽标计数已 accepted、尚未进入该 Agent 上下文的入向消息（与 `agent_status` 的 `pendingInbound` 同一口径，含 Message Box 窗口与原生队列两级）：接收方忙时显示 dim，表示正常排在当前回合后；接收方 idle 却未读时显示 warning，表示读取已超时。`/agents` 树行使用同一徽标，详情面板头部写明 `Inbound: N queued` 或 `Inbound: N unconfirmed`。不拦截编辑器按键或终端滚动，完整列表通过 `/agents` 浏览。来信与发送共用方向、收据和正文布局，不重复调用/结果；来信使用 Pi 原生消息卡片背景，与工具卡片保持相同内边距；其他工具使用 `Create Review · idle`、`Status Review · tool` 等专用模板。长消息和工具结果使用 Pi 的展开键查看，默认 `Ctrl+O`。

输入 `/agents` 打开只读关系树。每行显示一个当前状态；`↑↓` 选择，`←→` 折叠或在父子间移动，`f` 打开状态筛选，`Esc` 关闭。按 `Enter` 会在树之上叠加详情面板：

- 上半部分是基础信息：名称与状态、ID、模型、思考等级、Profile、父子关系、Cwd，以及存在的退出原因与最近回合错误。
- 下半部分按时间顺序展示该 Agent 的对话：user/assistant 回合、工具调用与结果、事件和协调消息，打开时锚定最新一条。user/assistant 回合直接用 Pi 自己的消息组件渲染，所以 Markdown、代码高亮、用户消息背景卡片和 thinking 可见性与主对话一致；每次工具调用与其结果合并为 Pi 风格的同一张卡片，各块之间保持 Pi 的前导空行间距。
- `↑↓` 逐行滚动，`PageUp/PageDown` 翻页，`Home/End` 跳到最早/最新，`e` 展开技术字段与工具 payload，`r` 立即重读；滚动到顶部会自动回填上一页。`Esc` 返回树，再次按下关闭。Pi 的 regular TUI 模式下 `PageUp/PageDown` 可能被终端自身滚动缓冲或 tmux copy-mode 截走，此时用 `↑↓` 滚动。
- 列表严格只读：不能编辑、发送或操作生命周期。投递状态更新折叠为同一行消息，活动心跳不进入对话，生命周期里程碑保留。
- Agent 工作时面板自动刷新。贴底时新消息自动跟随；向上滚动后位置不变，状态行显示 `↓ N new`。

`f` 在树下方打开筛选面板，每个生命周期状态一行三态：`any / only / hide`。空格或回车循环当前行，`x` 清空全部，`Esc` 回到树。语义与 `agent_list` 的 `states`、`excludeStates` 一致：`only` 选择状态，`hide` 排除状态，单行不会同时表达两者。live 会话默认 `hide closed`，fork 默认不筛选，因为它可能整树都已关闭。标题始终显示当前筛选（`filter · hide closed`、`filter · all`）。

筛选只裁剪关系树。自身不匹配、但仍有可见后代的节点以 dim 作为结构行保留，因此 `only` 筛选不会让匹配项失去上下文；折叠只隐藏后代，不会整棵拿走有匹配的子树。改变筛选条件时，选中项迁移到自身、最近的匹配祖先或首个可见匹配行，所以树里看到的就是筛选结果；而节点自身发生状态变化时，选中项不会被抽走，直到你移开。无匹配时树显示 `No agents match the filter · f to change`。筛选随查看器打开存在，不落盘，也不影响工具调用。

导航键遵循 Pi 的键位配置，界面显示实际绑定。选中 child 只是查看，不切换会话、不唤醒 Agent，也不改变模型上下文。工具结果保留调用时快照，实时状态看概览和查看器；空闲不代表成功，已读不代表工作完成。fork 标注历史只读。

对话按需分页读取；只有正在工作的 Agent 才轮询，且用文件 mtime/size 与注册表条数门控。原生读取仍会读整个文件，内容截断限制不变。

对话按需分页读取，不自动轮询历史文件；原生读取仍有整文件读取成本和内容截断边界。实现及实机验收见 [TUI 验证记录](docs/validation/tui.md)。

## 恢复与边界

用 Pi 原生会话选择器重新打开原 root session。恢复/list 不启动 child；向 stopped 目标发新消息才逐层懒唤醒必要祖先及目标，沿用原 ID/session/config，祖先没有额外模型回合。closed 不可通过 send 自动复活，unknown 不允许重复 spawn。fork 是历史只读视图，不接管原树。

- 消息状态：`accepted` = 已发送入队、未读（唯一非终态）；`delivered` = 接收方会话已 flush（读取确认）；`dropped` = 接收方在读之前结束（close/exit）；`failed` = 硬失败（传输/拒绝）；`unknown` = 重启恢复或无法判定。send 最多等待 ~5s：窗口内读到返回 `delivered`，否则返回 `accepted`；硬失败 `failed` 同样内联返回。之后只有 `delivered` / `dropped` 会通过一条会唤醒发送方的投递回执系统消息送达（message id + 发送方 → 接收方 + outcome，不含正文）。只有 `unknown` 不自动重放，必须 inspect。
- 每个 child 就是 Pi 原生 session：id 与 `<timestamp>_<sessionId>.jsonl` 文件名都由 Pi 分配，位于 root session 目录；child `agentId` 就是这个 session id。header 的 `parentSession` 指向直接父 Agent 的 session 文件，因此 `/resume` 里子会话缩进挂在父会话下，原生 session 名为 `subagent: <name>`。这意味着子会话会出现在 session picker 与 `pi -c` 中；直接打开子会话是只读的——root 入口检测到 `parentSession` 就不会接管该 session。若子会话文件被删除后又被裸 append 重建（无 header），启动会以 `PI_SUBAGENT_CHILD_SESSION_INVALID` 拒绝复用。改动前创建的子会话保留它当时的 Pi session id 与旧路径；记录的 session 路径才是权威，因此 session id 不同不会阻止恢复，旧 child 仍可启动。启动时生成的 `<child>.system.md` 在旁边；注册表仍是 root 原生 custom entries，owner 标记在 root session 文件旁。
- 唯一注册表是 root Pi 原生 custom entries；每个 child 用自己的 Pi 原生 session，不建第二数据库/关系日志。旧 v1 只读投影 Agent/Message；Task 历史不执行、不转成新消息，不迁移改写旧文件。
- 任何父进程退出都要求全部后代退出。使用 core close、native RPC disconnect 与 child 自身 watchdog，无 reaper/guardian/daemon。严格生命周期测试失败就停止报告，不手动补杀冒充通过。
- 子进程是与父同权的完整 Pi 会话：按同样的项目信任规则加载全部扩展、skills、prompt 模板、主题和项目上下文，并叠加受控 child 扩展与 bundled Skill；不复制父对话。这不是文件系统或权限沙箱，子 Agent 仍具有宿主用户权限。
- 读取排除 hidden reasoning、原始 RPC/认证数据与 token stream；可见工具输出仍可能包含使用者自己打印的敏感文本，不能当作通用脱敏器。单页最多 100 条并截断内容；目前仍整文件读取原生历史。
- 每棵树最多 128 个 Agent、2048 条 Message（包括保留历史）；达到上限拒绝新增，不自动删除历史。
- child 工具的 AbortSignal 只取消本地桥接等待，不撤销 root 已接受的操作。先查询收据/历史，不盲目重试。
- 生命周期持久化失败后 manager 拒绝继续协调，但仍尝试清理全部已拥有进程；不能宣称状态记录已经更新。
- 同 root 的 owner 标记独占创建，正常关闭释放。崩溃后可能残留 `<root-session-file>.pi-subagent-owner`；遇到 `ROOT_OWNER_CONFLICT`，须确认原 owner/全部后代退出且无其它 owner，再由用户明确处理该单个标记。不要批量删除标记或 native sessions。
- 原生 append 无 fsync/跨文件事务；不承诺掉电耐久、exactly-once 或模型必定遵循消息。

## 文档与验证

本地验证证据、原生会话和运行日志保留在 Git 忽略的 `.local/` 下，不随仓库分发。文档中的路径使用仓库相对路径或明确的占位符，不记录个人主目录、设备挂载路径、凭证或其它项目的本机配置。

- [需求](docs/requirements.md) · [设计](docs/design.md) · [实施计划](docs/remove-task-plan.md) · [验证路线](docs/roadmap.md)
- [当前实施索引](docs/implementation-plan.md) · [TUI 设计与实施记录](docs/tui-plan.md) · [Pi 接口调研](docs/pi-research.md) · [外部方案研究](docs/research/comparison.md)
- [新版验证与自审](docs/validation/agent-only.md) · [Agent profile 验证](docs/validation/profiles.md) · [旧版验证记录（历史）](docs/validation/implementation.md)

本项目真实模型测试只允许 **`openai-codex/gpt-5.6-luna` / `high`**，核对原生实际元数据，最多同时 R/A/C 三个主体，不回退其它模型。该约束仅用于项目验证，不硬编码最终用户模型默认。
