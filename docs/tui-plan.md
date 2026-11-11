# Agent TUI 可观察性设计与实施计划

状态：用户已批准并实现极简展示、十工具专用模板，以及树 / 叠加详情两级查看器。验证结果见[验证记录](validation/tui.md)。功能基线为 `9492e3c`，批准计划为 `3c2b0c0`。协调合同以 [Agent-only 设计](design.md) 为准。

## 当前交互版（取代下文首版的概览与详情规则）

用户确认保留 RPC 架构，只增加可直接复用的组件，不实现整个子 Agent TUI 镜像。

- `AgentViewer` 同时用于常驻卡片、`/agents` 与详情内的后代关系区。卡片最多五个树行，完整树可滚动访问，不再裁剪为五个直属子级或展示 `+ N more`。统一沿用树的注册表顺序；默认 live 隐藏 closed，历史 fork 不筛选。
- 每个 Agent 只占一行，增加模型/thinking、当前工具及其紧凑参数预览、公开文本短预览、真实状态起始时间推导的耗时、接收方回复 Watchdog 数量与最近期限。Bash 显示具体 command，其他工具优先显示 path、pattern、query 等标量参数。窄屏优先裁剪细节。紧凑卡片隐藏 filter，仅完整 `/agents` 保留筛选。公开文本只保留内存中最后 256 字符，概览最多显示 10 个字，独立 UI 秒级定时刷新，不逐 token 写注册表；不展示隐藏推理。历史视图不伪造实时计时，旧记录缺少起始时间时省略耗时。
- fullscreen 下复用 Pi 的 `handleMouse`：滚轮只滚动命中的列表；点击行立即打开详情，点击 `↓N` 打开 `AgentMessageBox`。常驻卡片不请求键盘焦点；按 `tui.mode` 区分 fullscreen/regular，regular 禁用树鼠标处理并只提示 `/agents` 键盘入口，详情内关系区提示 Tab/方向键，不展示不可用的点击/滚动操作。
- Message Box 从注册表读取该 Agent 的 accepted 入向消息，显示来源、完整正文、delivery、ID 和时间，覆盖缓冲窗口及 native queue。按 `m` 或点击详情 `Inbound` 行也可打开；随状态刷新，不发送或重投。
- 详情保留基础属性、分页、贴底跟随与只读边界。工具使用 Pi 的 `ToolExecutionComponent` 和已知的 builtin/coordination renderer；edit 禁止实时预览，只使用已记录的 diff。UI 显式请求有界、脱敏的 tool details，不改变 `agent_read` 默认返回。
- 终端至少 28 行时展示详情中的后代关系区，鼠标和 Tab 可进入该区域继续浏览。嵌套详情按栈返回；reload/switch/shutdown 释放全部面板与订阅。
- 不加载第三方 child 插件，不回放其 widget/footer/overlay，不转发点击到 child，不增加 RPC/PTY 通道、会话切换或模型调用。原有历史截断、无 hidden reasoning 和非逐 token 展示限制保留。

下面保留首版设计与验证脉络；与本节冲突的内容以本节为准。

## 目标与边界

让用户看清直接关系、执行状态及收发内容，不依赖模型转述或 JSON。

- 沿用 Pi 主题、等宽排版和原生工具容器；固定标签为英文，名称及正文不翻译。
- 常驻概览、主对话展示、`/agents` 按需查看三层结构；不替换 footer/editor。
- 当前会话只称 `Self`，普通视图不附自己的名称或短 ID。其他 Agent 仅显示名称，同名时才附短 ID。
- 首版只读：无发送或生命周期操作按钮，不切换原生 session，不唤醒 Agent，不增加模型调用或第二份持久化日志。
- 后台 child 仍是 RPC 进程，无独立 TUI；查看 child 不改变当前身份或权限。

## 一、常驻概览

输入框上方显示直接关系：

```text
Self
├─ Implement · tool
└─ Review · idle
```

同时有父级和子级时：

```text
Coordinator (parent) · generating
└─ Self
   └─ Review · idle
```

仅有父级显示父级和 Self；无父无子或尚未注册时返回空行数组。只显示直属子级，不显示兄弟、孙级、消息数或 `/agents` 提示。closed 子级不显示，避免终止关系挤占活跃子级；stopped 仍显示，因为新消息可唤醒。子级按活跃优先、组内创建时间从新到旧排序；starting/closing 及 open 下的 generating/tool/compacting/retrying 为活跃，其余为非活跃，unknown 不推断为正在执行。最多五个子级，溢出另用一行 `+ N more` 显示剩余数量。外层使用带 Agents 标题的细边框，含父级、Self、溢出行和边框最多十行，保留 historical 标记。普通终端模式不拦截滚动和编辑器输入，完整列表通过 `/agents` 浏览。Self 使用 accent；仅状态文字按语义着色，名称和树线不染色。starting/closing/generating/tool/compacting 使用 accent，idle 使用 muted，retrying/stopped/unknown 使用 warning，closed 使用 dim；不以绿色表示 idle 成功。

状态只显示一个：`open` 时显示 activity，否则显示生命周期。行尾的 `↓N` 徽标计数该 Agent 已 accepted、尚未进入上下文的入向消息（与 `agent_status` 的 `pendingInbound` 同一口径，含 Message Box 窗口与原生队列两级）：接收方忙时用 dim 表示正常排在当前回合后（`queued`），接收方 idle 却未读时用 warning（`unconfirmed`，与 `readState` 同一分类）。后台状态通知合并后自动刷新，不抢输入焦点，不读取 session 文件。

## 二、主对话消息与工具

来信、发送和查看器消息共用方向、收据、正文布局：

```text
Self → Review                              accepted
请检查恢复边界。
```

默认隐藏 ID、时间和 `followUp`，非默认模式显示 `steer`。长正文有界折叠，失败原因不随正文隐藏。展开显示技术信息。`accepted` 仅表示接受，`delivered` 仅表示进入上下文，不表示已读或完成；`failed`、`unknown` 分别强调失败与不确定。

实际当前会话来信通过 `pi-subagent-message` renderer 展示，显式使用 Pi 原生 Box 消息背景及与工具相同的横纵各一格内边距。自定义消息 renderer 会替换 Pi 默认容器，而工具 renderer 仍由原生工具容器包裹，因此不为十工具重复嵌套卡片。不另注入一条模型消息，不重投旧消息或修改旧会话。子孙内部沟通只在查看器中读取。

十工具使用独立模板：

| 工具 | 默认展示 |
| --- | --- |
| create | `Create Review · idle · accepted`（有初始消息时）；下一行展示实际模型与思考等级，再展示正文，不另加消息标签或方向 |
| send | 单份方向、正文与收据，调用和结果不重复 |
| status | `Status Review · tool` |
| interrupt | `Interrupt Review · accepted`，不推断已经退出 |
| close | `Close Review · closed`；多节点保留逐项结果 |
| resume | `Resume Review · idle`，展示实际观测 |
| list | Self、父级、请求范围内的关系树和分页提示 |
| read | 可见历史；Agent 消息共用消息布局，工具 payload 默认折叠 |

调用未完成时使用 creating/sending/checking 等进行时；失败显示原因，旧版缺少 details 时回退文本。原始参数和结构化结果仅在展开时显示，模型工具合同不变。工具调用的名称与回执为该调用的展示快照；reload 在注册表恢复前构建组件时，允许补齐尚未解析的名称，不改写已知名称或回执。不会用最新执行状态改写旧记录；查看器和概览显示最新状态。

## 三、`/agents` 两级查看器

`/agents` 先打开一个只读关系树面板；选中节点按 `Enter`，在树面板之上叠加第二个详情面板。两个面板都是 Pi overlay，详情关闭后焦点自动回到树，树的状态在后台继续刷新。树选中项标记当前查看对象，Self 始终绑定当前会话，而非当前选中节点。

### 树面板

- 每行显示名称、缩进树线和状态（`open` 显示 activity，否则显示生命周期），状态按既有语义着色；pending 入向消息追加 `↓N` 徽标，着色与概览同一规则；selected/self 行用 accent，结构行 dim。
- 高度自适应内容并受终端行数约束；无匹配时显示 `No agents match the filter · f to change`，空注册表显示 `No agents`。
- 使用注入 keybindings：`↑↓` 选择，`←→` 折叠或跳到父/子，`Enter` 打开详情，`f` 打开筛选，`Esc` 关闭。

### 详情面板（叠加）

上下结构：上方是基础信息，下方是只读对话列表。

| 区域 | 默认内容 | `e` 展开 |
| --- | --- | --- |
| 基础信息 | 名称与状态、ID、模型/思考/Profile、父子关系、Cwd、pending 入向消息（`Inbound: N queued` 或 `N unconfirmed`），存在的退出原因与最近回合错误 | session 路径、创建/观察/关闭时间 |
| 对话列表 | 合并时间线中的 user/assistant、工具调用/结果、事件、协调消息 | 工具 payload、历史时间及消息技术信息 |

不显示 `Parent: none`、`Children: none`、`Stop reason: none` 等空字段。

- user/assistant 条目直接复用 Pi 导出的原生消息组件（`UserMessageComponent`、`AssistantMessageComponent`），所以 Markdown、代码高亮、用户消息背景卡片和 thinking 可见性与 Pi 主对话一致；工具条目用 Pi 的标题/输出样式（`toolTitle` 粗体 + `toolOutput` 正文，默认折叠 10 行，`e` 展开完整 payload），工具结果紧贴其调用。协调消息与事件保留本扩展自己的方向+收据布局，因为 Pi 没有对应语义。
- 列表按时间顺序展示，打开时锚定最新；`↑↓` 逐行滚动，`PageUp/PageDown` 翻页，`Home/End` 跳到最早/最新，`e` 展开技术字段，`r` 立即重读，`Esc` 返回树。Pi 的 regular TUI 模式下 `PageUp/PageDown` 可能被终端自身滚动缓冲或 tmux copy-mode 截走，此时用 `↑↓` 滚动。
- 每页 30 项按需读取；滚动到顶部时自动回填更早的一页并保持视觉锚点。对话内容不可编辑，也没有发送或生命周期入口。
- 合并语义：`agent_message` 按 messageId 折叠，投递状态更新就地改写同一行而不是重复正文；活动心跳类 `agent_observation`（open 下的 generating/tool 等）不进入对话，`starting/closing/stopped/closed/unknown` 等生命周期里程碑与 stopReason 保留。
- 自动刷新：state 订阅（注册表写入防抖合并）加 1.5s 轮询；轮询用文件 mtime/size 与注册表条数门控，正在工作的 Agent 无条件重读。贴底时新消息自动跟随；已向上滚动时保持位置，并在状态行显示 `↓ N new`。
- 不显示 hidden reasoning 或原始 RPC；可见工具文本可能含用户打印的敏感信息，不宣称全面脱敏。
- 保留 closed/stopped 节点记录；tree 默认只在 `closed: hide` 下裁剪，fork 标记 historical 且默认不筛。缺失历史、读取错误、截断均显式呈现。

### 状态筛选

筛选只作用于关系树，不改对话列表，不做排序。六个生命周期状态各有一个三态值 `any / only / hide`，与 `agent_list` 的 `states`（选择）和 `excludeStates`（排除）同一语义；三态单行不会产生“同时只选又排除”的矛盾条件。

- `f` 打开筛选面板（复用 Pi 的 SettingsList 与主题），空格/回车循环当前行，`x` 一键清空，Esc 返回树。面板固定显示在树行下方，筛选变化即时反映到上方树。面板以 `[Filter]` 标记焦点。标题显示 `filter · hide closed`、`filter · only open` 之类的固定顺序标签，为空时显示 `filter · all`。
- 默认值：live 会话 `closed: hide`（与之前 `c` 的行为一致），fork 全 `any`。筛选随查看器打开存在，不落盘、不传给模型工具。
- 结构行：自身不匹配但有可见后代的节点以 dim 保留，`only` 筛选不会让匹配项变成孤儿；折叠只隐藏后代，不会把整棵有匹配的子树拿走。
- 选中项：改筛选条件或节点状态变化导致选中项消失时，选中项迁移到最近的匹配祖先或首个可见匹配行；点击查看过的节点也不能覆盖筛选结果。没有任何匹配时显示 `No agents match the filter · f to change`。已打开的详情面板独立保留，Esc 关闭后回到筛选后的树。

## 实施与验证

1. 状态订阅及只读投影 → 提交后通知、异常隔离、收据去重、释放订阅。
2. 消息与十工具模板 → 部分参数、失败/旧结果、名称冲突、调用结果去重、快照稳定、中文宽度。
3. 概览 → 四种父子关系组合、隐藏兄弟/孙级、无计数、有限行高、后台刷新。
4. 查看器 → 树导航、叠加详情、回填与滚动保留、自动刷新与 `↓ N new`、只读历史、异常提示、状态筛选与选中迁移。
5. `npm run typecheck`、`npm test`，以及 tmux 中的真实 Pi TUI 宽窄布局、消息、原生工具容器验收。
6. 更新 README 和验证记录；原始捕获和合成会话只写忽略的 `.local/`。

代码集中在 `src/ui/agent-format.ts`、`agent-messages.ts`、`agent-renderers.ts`、`agent-tui.ts`、`agent-viewer.ts`、`agent-detail.ts`。core 只增加状态订阅及消息计数/分页查询。`ctx.mode === "tui"` 保护交互 UI；session shutdown/reload/switch 释放订阅、计时器、详情与查看器。

本轮不重跑真实模型协作；合成树只验证 UI，不作为进程协调证据。Linux、四进程组合及历史整文件读取限制仍保留。
