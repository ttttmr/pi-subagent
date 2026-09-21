# Agent TUI 验证

## regular / fullscreen 模式提示

- 本轮 `npm run typecheck` 与全量 276 项测试通过，同时包含取消历史累计数量限制的恢复回归。
- 模式与滚轮修复新增两项回归，修复前实际 2 项失败，修复后交互测试 15/15 通过。所有列表通过 getter 读取当前模式；滚轮仅命中可见树内容区（包含 Self），标题、底栏与边框不滚动树。
- Pi 0.86.1 隔离配置、无模型真实终端验证：regular→fullscreen→regular 不重建 widget 即更新提示，fullscreen 标题/底栏滚轮保持 1-5/13，Self 行滚轮变为 2-6/13，点击 Agent 打开详情。证据：`.local/validation/review-current/fixed-ui-*.txt`；红绿与全量日志同目录。

- 共享列表读取实际 `tui.mode`。fullscreen 保留鼠标提示与处理；regular 常驻卡片只提示 `/agents to view all`，不暗示卡片自身可以键盘导航，详情内关系区提示 Tab 与键盘操作，不再展示不可用的点击/滚动提示。
- 回归覆盖 controller 模式传递、regular 忽略鼠标事件、完整/嵌套列表的键盘 Enter 与 `m`，fullscreen 仍可点击。
- Pi 0.86.1 regular、110×40、合成数据实机确认 `/agents` 正常打开，方向键与 Enter 可进入详情，常驻卡片与展开列表无鼠标提示。捕获：`.local/validation/interactive-ui/regular-agents.txt`、`regular-keyboard-detail.txt`。

## 单行 Agent 遥测

- 树行显示模型/thinking、当前工具名或公开文本短预览、状态耗时、接收方 Watchdog 最近期限及请求数。紧凑卡片隐藏 filter，展开视图保留；每个 Agent 只占一行。
- `npm run typecheck` 与全量 264 项测试通过，包含 RPC 公共文本/隐藏推理边界、状态计时、非持久化预览、Watchdog 与窄屏回归测试。末尾分隔符裁剪修正后，单行遥测 4 项测试再次通过。
- Pi 0.86.1 fullscreen、110×40、合成数据实机确认：紧凑卡片五行、模型/工具/中文预览、计时和 WD、展开 13 行，以及新增遥测后中文队列徽标命中。Message Box 的 Markdown 卡片与 End 到队尾也已实机确认，无模型调用。
- 捕获位于 `.local/validation/interactive-ui/telemetry-{widget,expanded,message-box,message-box-bottom}.txt`。展开视图捕获中发现预览裁剪留下孤立分隔符，随后已移除裁剪末尾分隔符。
- 历史视图不展示实时倒计时；旧记录无起始时间时不猜测耗时。工具信息在概览中以紧凑形式展示，Bash 包含 command，公开预览仅内存保留最后 256 字符且概览最多显示 10 个字；不是子 TUI 镜像。

## Message Box 展示优化

- 消息改用 Pi 的 Markdown 与消息背景卡片；头部只显示来源和投递方式，移除重复 Delivery 与 accepted 标签。消息 ID、时间和端点 ID 默认隐藏，按 `e` 展开。
- 队列刷新时按消息 ID 保留当前阅读位置，前面的消息被读走不会让正文跳动。
- `npm run typecheck` 通过，`npm test` 259/259 通过。新增卡片/Markdown/技术字段切换与阅读位置保留测试；先前真实终端捕获是交互版证据，不作为新卡片布局的实机验收。

## 当前交互版验证

- `npm run typecheck` 通过；`npm test` 257/257 通过。新文件 `test/agent-interactive-ui.test.ts` 有 8 项交互测试；旧的五子级加 more 静态概览测试已由共享组件测试替换。
- 覆盖常驻/展开共用树、滚动后不被后台刷新拉回、行与队列徽标分开命中、中文列宽、closed/stopped/历史与未注册状态、队列全文/投递方式/自动移除、嵌套详情、Tab/Esc 焦点往返、订阅释放、原生工具与记录 diff、UI-only details 脱敏且不改变 `agent_read` 默认输出。
- 全量测试第一次在 tmux 中继承了宿主 tmux server 的 `PI_SUBAGENT_*` 环境，使 root 入口按 child 跳过注册。仅在测试进程中清除这些变量后重跑通过，未修改运行时保护或全局环境。
- 依赖基线 Pi 0.85.1；实际终端验收使用本机 Pi 0.86.1 的 fullscreen 模式、`test/fixtures/tui-preview.ts` 合成数据，无模型调用。`/preview_interactive` 创建 13 行可见树及长队列消息。真实 SGR 鼠标事件验证了常驻树滚动、点击 Worker 直接进入详情、点击中文 Agent 的 `↓1` 直接打开 Message Box；End 可看到队尾 `QUEUE_END` 与消息元数据。`/agents` 展开显示全部 13 行；点击检查 Agent 的详情可见嵌套 Agents 区域，Home/PageDown 可回填并浏览原生 Markdown 与工具卡片。
- 实机捕获位于忽略目录 `.local/validation/interactive-ui/`：`widget-scrolled.txt`、`widget-click-detail.txt`、`message-box.txt`、`message-box-bottom.txt`、`agents-expanded.txt`、`detail-relations.txt`、`native-tool-card.txt`。全量测试日志为 `tests.log`。
- 本轮只复用组件，不验证或声称支持第三方 child 插件 UI 镜像。regular 模式不支持鼠标捕获，保留键盘路径；Linux 未验证。

## 结果

[只读 TUI 计划](../tui-plan.md)已实现。`npm run typecheck` 通过，`npm test` 的 100 项测试全部通过，其中新增 24 项 TUI 测试，原有 76 项协调与原生无模型测试保留。

本轮没有调用模型，没有增加生命周期控制按钮或消息发送入口。下文按验收顺序保留历史记录；早期布局和测试数量不代表当前版本，当前展示规则以 [TUI 设计](../tui-plan.md)为准。

## 自动化覆盖

`test/agent-tui.test.ts` 覆盖：

- 状态提交后通知、嵌套创建、活动与收据变化、失败写入不通知、订阅释放和观察者异常隔离。
- 同名与短 ID 冲突、中文宽度、终端控制字符过滤、有限行高和生命周期语义。
- 八工具的部分参数、旧结果、错误、折叠与展开，以及来信正文不重复、不被 renderer 改写。
- 关系树导航、窄屏详情、消息收据去重、对话分页与刷新、返回时保留浏览位置。
- 历史文件缺失、hidden reasoning 过滤、fork 历史标识、只读查询不写状态。
- root 空闲时合并后台重绘、重新绑定时释放旧订阅和计时器，RPC/print 模式不访问 TUI。

## 首轮真实终端验收（中文界面，历史记录）

使用 Pi 0.85.1，在 tmux 内运行生产扩展与 `test/fixtures/tui-preview.ts`。后者使用合成状态和原生格式的可见对话样本，不启动 child 进程，也不绕过生产持久化门槛。

| 检查 | 结果与本机证据 |
| --- | --- |
| 120 列宽屏 | 树与详情分栏，当前身份和正在查看的 Agent 分开显示；`tui-preview-wide.txt` |
| 60 列窄屏 | 改为树或详情单栏，中文、完整 ID 和路径可滚动查看；`tui-preview-narrow*.txt` |
| 缩放、焦点与退出 | 查看检查 Agent 后缩窄窗口，Esc 返回树再关闭，原编辑器仍保留 `draft-not-sent`；`tui-preview-draft.txt` |
| 新来信 | 正文默认折叠，实际 `Ctrl+O` 展开；`tui-message-collapsed.txt`、`tui-message-expanded.txt` |
| 后台刷新 | root 未运行模型，子级从调用工具变为生成中，概览自动更新；`tui-background-before.txt`、`tui-background-after.txt` |
| 消息与对话 | 收据、正文、分页和刷新可用，第二页刷新不跳回首页；`tui-messages.txt`、`tui-history*.txt` |
| 主题 | 切换到 light Theme 对象，只改变进程内主题，未写全局配置；`tui-theme-light.ansi` |
| 生产入口 | 新会话运行 `/agents`，明确显示尚未持久化，不创建 Agent 或调用模型；`tui-production-unpersisted.txt` |

上述捕获文件和完整测试输出均位于忽略的 `.local/`，可能含机器路径，不进入 Git。终端验收进程正常退出，未用强制杀进程冒充生命周期通过。

可复现的合成预览入口：

```bash
pi --no-extensions --no-skills --no-prompt-templates \
  -e ./test/fixtures/tui-preview.ts --session-dir ./.local/tui-preview/sessions
```

该命令需要持久终端。使用 `/agents` 浏览；预览专用的 `/preview_message`、`/preview_tick`、`/preview_draft`、`/preview_theme light` 分别检查来信、后台重绘、草稿和主题，不随生产扩展注册。

## 英文及隐藏空概览修订

按用户反馈，固定文案改为简短英文，保留 Agent 名称和消息原文。尚未注册，或当前 Agent 没有父级且没有子级时，概览渲染零行；有父级或子级时仍显示。`/agents` 空状态改为 `No agents registered yet.`，不再把注册表为空误称为未持久化。

新增用例覆盖空注册表、独立 Root、仅有父级、仅有子级及固定文案语言，原有后台更新测试补充隐藏到显示的转换。类型检查及 88 项测试全部通过。

使用真实 Pi 终端复查了生产扩展启动时概览隐藏、`/agents` 英文空状态、120 列分栏、60 列详情、英文来信折叠和展开。原中文名称、正文保留，两个预览进程正常退出，无模型调用。证据保存在 `.local/tui-english-*.txt`，测试日志为 `.local/tui-english-tests.log`。

本次没有改为自动注册 Root，沿用协调工具的按需注册；这不影响无协作关系时隐藏概览的行为。

## 极简关系与专用工具模板修订

本轮概览只保留直接父级、Self 和直属子级，无人数、孙级或 `/agents` 提示；Self 隐藏真实名称和短 ID，其他节点仅在重名时消歧。状态折叠为 activity（open 时）或生命周期。查看器不重复 self/view 标题，技术字段用 `e` 展开。

发送和来信共用方向、收据及正文。原生 `ToolExecutionComponent` 实测确认调用/结果共用 state 后，sending 被 accepted 替换，正文仅一份；其余工具按操作名、进行时和结果状态展示。新增自动化覆盖 Self 锚定、父子同时存在、隐藏兄弟/孙级、新建重名 Agent、快照稳定、原生容器去重、失败原因始终可见及 unknown 不误报 failed。

真实 Pi 0.85.1、tmux、无模型调用的本机证据位于 `.local/minimal-tui/`：

| 检查 | 捕获 |
| --- | --- |
| Root + 子级，以及父级 + Self + 子级 | `root.txt`、`parent-widget.txt` |
| 120 列分栏与 60 列单栏 | `viewer-wide.txt`、`viewer-narrow.txt` |
| 窄屏消息方向、正文及 delivered | `messages-narrow.txt` |
| 原生工具进行中与回执，无正文重复 | `tools-progress.txt`、`tools-receipt.txt` |
| 来信折叠与实际 Ctrl+O 展开 | `incoming.txt`、`incoming-expanded.txt` |
| 生产扩展新会话无概览占位 | `empty.txt` |
| 完整类型检查与 95 项测试 | `tests.log`（类型检查另由 tmux 输出确认） |

`/preview_parent` 只改变合成查看身份，不切换实际 session；`/preview_tools` 使用原生工具容器，但不执行工具或写入假 assistant 会话记录。本轮没有重跑第一轮的所有主题和草稿组合，这些行为保留原有自动化和历史验收证据。

## 创建配置与子级状态复查

创建结果默认增加 `Model: provider/model · Thinking: high` 一行，读取实际创建结果而非调用参数中的可选值。类型检查及 95 项测试通过，创建回执测试确认配置同一行；概览测试覆盖六种 activity、30/60/120 列，并确认 Self 不附状态。

真实 Pi 合成预览仍显示 `实现 · tool`、`检查 · idle`，原生创建工具容器显示模型和思考等级；证据为 `.local/minimal-tui/status-widget-current.txt`、`create-config.txt`，未调用模型。尚未复现用户当前界面中子级状态缺失，因此没有据此改动状态刷新逻辑；仍需实际界面证据定位差异。

## 创建标题与 reload 名称修复

初始消息不再单独显示 `Initial message` 或发送方向，收据放入创建标题，配置后直接显示正文。

Pi 0.85.1 的 reload 顺序为 `beforeSessionStart` 重建聊天记录，然后发出 `session_start`。原 renderer 提前缓存空名称表，导致后续一直显示 ID。现仅补齐尚未解析的名称和 Self，已解析名称及工具回执仍保持快照。回归测试先运行得到失败，再修复并通过；完整类型检查和 96 项测试通过。该工具共享路径覆盖八工具，查看器直接查询注册表、来信使用持久化 envelope 名称，不依赖这份提前生成的缓存。

真实 Pi 中以合成的恢复顺序操作原生工具容器，确认注册表恢复后 `root_preview → agent_abcd12` 变为 `Self → 检查`，accepted 与正文不变；证据为 `.local/minimal-tui/reload-label-before.txt`、`reload-label-after.txt`，不是重新执行真实模型任务。创建标题截图为 `create-title-receipt.txt`。此阶段尚未改变主题映射，后续配色验收见下一节。

## 底部状态配色

用户批准后，仅调整底部概览：活动和启动/关闭中为 accent，idle 为 muted，retrying/stopped/unknown 为 warning，closed 为 dim。Self 保持 accent 且不附状态。其他 Agent 名称和树线使用正常前景，不再整行染色；不改查看器选中样式和消息回执配色。

新增测试逐一验证 11 种生命周期/活动组合、着色范围及 Self 无状态，类型检查和全部 97 项测试通过。真实 Pi 检查 120/40 列及父级+Self+子级，ANSI 捕获确认仅状态被着色：`.local/minimal-tui/state-colors-wide.ansi`、`state-colors-narrow.ansi`、`state-colors-parent.ansi`。无模型调用或全局主题修改。

## 子级排序与高度限制

概览只显示直接关系。活跃子级优先，同组按创建时间从新到旧排序；最多五个子级，超出另加一行 `…`。父级和 Self 固定在前，整体最多八行，不改变查看器排序或持久化顺序。

自动化覆盖活跃分类、组内新旧排序、五个子级时无省略、超额省略、20/40/120 列宽度、输入数组不变，以及兄弟和孙级不进入概览。类型检查和全部 98 项测试通过。

## 来信卡片与实时概览分隔

Pi 0.85.1 的自定义消息 renderer 直接替换默认消息容器；原实现仅返回正文，来信因此没有卡片。现显式使用原生 Box、customMessageBg 及横纵各一格内边距，与工具容器对齐。八工具已有原生工具卡片，不重复套容器。

底部概览增加 Agents 标题与细边框，溢出显示 `+ N more`，最多十行（含边框）。普通终端模式由终端处理鼠标滚动；本轮不增加独立焦点或拦截编辑器按键，完整列表仍用 `/agents`。

类型检查和全部 100 项测试通过，新增原生 CustomMessageComponent 的折叠/展开、背景及内边距测试，以及概览边框、剩余数量和宽度限制测试。真实 Pi 无模型预览覆盖 120/40 列来信、Ctrl+O 展开与底部卡片分隔；ANSI 捕获位于 `.local/agent-cards-wide.ansi` 和 `.local/agent-cards-narrow.ansi`。

## 隐藏 closed、去已读与状态判定合并修订

概览过去把 closed 子级也计入五个子级名额；会话运行久了，已结束的节点会挤掉仍然活跃的子级，卡片也不会随关系结束而消失。现在概览不显示 closed 子级，stopped 仍保留（新消息可以唤醒它）；只剩 closed 关系时概览整体隐藏。

`/agents` 树默认隐藏 closed，标题显示 `closed hidden`/`closed shown`，`c` 切换。被选中的节点、以及仍有可见后代的 closed 节点始终保留，因此裁剪不会丢失当前查看对象，也不会让可达 Agent 消失；fork 默认展开 closed，因为它可能整树都已关闭。Info 页的父子字段仍是完整关系，不随树过滤变化。

类型检查和全部 117 项测试通过（TUI 25 项），新增概览隐藏 closed、父级行仍按 closed 语义着色、查看器默认隐藏/切换/选中保留，以及结构性保留 closed 节点；`agentActive` 与状态配色的等价性由现有概览排序/配色用例覆盖。

同轮按反馈移除查看器的已读/未读跟踪：不再有 `N new` 提示，选中节点也不再隐式清除标记，Messages 页只显示数量、页码和收据，`r` 只重读对话页（提示也只在对话页出现）。概览活跃排序与状态配色的判定合并为导出的 `agentActive`，配色只额外保留 `retrying`→warning 一个例外，避免新增 activity 取值时两处走偏；新增导出不进入模型工具合同。

真实 Pi 预览复查：`.local/tui-noread-messages.txt` 显示 Messages 页只有 `Messages: 1 · page 1/1` 与收据，`.local/tui-noread-history.txt` 显示 `r refresh` 仅在对话页出现在底部提示里。

真实 Pi 无模型预览新增一个 closed 子级：`.local/tui-closed-widget-wide.txt` 显示概览只剩活跃与 stopped 子级，`.local/tui-closed-wide-hidden.txt`、`.local/tui-closed-narrow-hidden.txt` 显示 120/60 列树下 closed 默认隐藏，`.local/tui-closed-narrow-shown.txt` 显示 `c` 展开及标题状态变化。预览进程正常退出，未做模型协作验证。

## 查看器状态筛选修订

上轮的 `c` 只覆盖 closed 一个特例。本轮把查看器筛选一般化为三态模型：每个生命周期状态取 `any / only / hide`，语义与 `agent_list` 的 `states`（选择）和 `excludeStates`（排除）一致；单行三态不会出现“同时只选又排除”的矛盾条件。面板用 Pi 的 `SettingsList` + `getSettingsListTheme`，不另写输入处理。

- `f` 打开面板，空格/回车循环当前行，`x` 清空，Esc 回树；宽屏面板占详情栏、左栏树保留以实时看到筛选效果，窄屏面板替换正文。`c` 已移除。
- 默认值与上轮行为一致：live 会话 `closed: hide`，fork 全 `any`。标题改为 `filter · hide closed` / `filter · only closed` / `filter · all` 这类固定顺序标签。
- 结构行规则把上轮的 closed 裁剪一般化：自身不匹配但有可见后代的节点以 dim 保留；折叠只隐藏后代，不再把有匹配的整棵子树拿走（上轮遗留的“折叠 + 隐藏 closed”组合会让节点无法从树里恢复，本轮一并修正）。
- 改筛选条件时选中项迁移到自身、最近的匹配祖先或首个可见匹配行；节点自身状态变化时不抽走选中项；无匹配时显示 `No agents match the filter · f to change`。

筛选算法拆到 `src/ui/agent-filter.ts` 的纯函数（`agentFilterSet/Mode/Matches/Label`、`agentTreeRows`、`agentFilterSelection`），与渲染分开测试。类型检查和全部 124 项测试通过（新增 5 项筛选单测，重写 1 项查看器用例），覆盖三态模型、标签枚举顺序、结构行、折叠、钉住与空结果、选中迁移。

真机无模型预览（增删重复的 closed/stopped 节点）证据：`.local/tui-filter-widget.txt` 概览仍不显示 closed；`.local/tui-filter-tree-wide.txt` 默认 `filter · hide closed` 且底部提示为 `f filter`；`.local/tui-filter-panel-wide.txt` 宽屏面板与左栏树共存；`.local/tui-filter-panel-cycled.txt`、`.local/tui-filter-panel-only.txt` 证明循环 `hide→any→only` 后标题与树同步变化、选中项迁移到唯一的 closed 匹配；`.local/tui-filter-cleared.txt` 为 `x` 清空；`.local/tui-filter-panel-narrow.txt`、`.local/tui-filter-tree-narrow.txt` 为 60 列下面板与树的切换。预览进程正常退出，本轮只发送 UI 按键，没有模型调用。

## 两级查看器与对话自动刷新修订

本轮把 `/agents` 从单面板三页签改为两级：先打开只读关系树，`Enter` 在树之上叠加详情面板（基础信息 + 只读对话列表）。详情用第二个 `ctx.ui.custom({ overlay: true })`，关闭时 Pi overlay 栈把焦点还给树。`Tab`、`1/2/3`、`n/p` 页签式导航被移除，Messages/History 合并为一条按时间顺序的对话。

- 列表按需分页（每页 30 项），打开锚定最新；滚到顶部自动回填上一页并保持视觉锚点。
- `agent_message` 按 messageId 折叠，投递状态更新就地改写同一行；活动心跳 `agent_observation` 不进入对话，`starting/closing/stopped/closed/unknown` 与 stopReason 保留。
- 自动刷新 = state 订阅（防抖 120ms）+ 1.5s 轮询；轮询用文件 mtime/size 与注册表条数门控，工作中的 Agent 无条件重读。贴底跟随新消息，向上滚动时保持位置并显示 `↓ N new`。
- 筛选面板固定显示在树行下方，筛选变化即时反映到上方树。
- 只读保证不变：无编辑、发送或生命周期入口。

实现拆分为 `src/ui/agent-viewer.ts`（树）、`src/ui/agent-detail.ts`（叠加详情）与 `src/ui/agent-tui.ts`（两级 overlay 编排）；`agentHistoryText` 抽出单项 `agentHistoryItemText` 供对话列表复用。类型检查和全部 164 项测试通过（重写/新增 6 项查看器与详情用例，覆盖回填、折叠、自动跟随、`↓ N new`、活动心跳过滤与缺失文件提示）。

真机无模型预览（Pi 0.85.1、tmux、`test/fixtures/tui-preview.ts`，新增 `/preview_output` 只追加合成输出）验收：

| 检查 | 结果 |
| --- | --- |
| 树面板 | 140 列下自适应高度，显示名称、树线与状态（`实现 · tool`、`检查 · idle`） |
| 叠加详情 | `Enter` 后在树之上显示基础信息（ID、Model/Thinking、Parent、Cwd）与对话列表 |
| 回填 | `Home` 后行数从 89 增到 137，显示最早条目且 `↑ earlier` 消失 |
| 自动刷新 | 详情打开期间新输出持续出现并贴底跟随（89 → 113 行） |
| 滚动保留 | 滚到顶部后新输出不抢视口，状态行显示 `↓ 2 new` |
| 筛选同屏 | `f` 后树行与筛选面板共存，切换后标题变为 `filter · only starting · hide closed` |
| 层级返回 | `Esc` 从详情回树，再 `Esc` 关闭，编辑器草稿不受影响 |

预览进程正常退出，本轮只发送 UI 按键与合成输出，没有模型调用。

## 原生消息展示与行滚动修订

用户反馈两点：详情面板的消息展示不像 Pi 主对话，且 `PageUp/PageDown` 按不了。

展示侧改为复用 Pi 导出的原生组件，新增 `src/ui/agent-history-view.ts`：

- `user` → `UserMessageComponent`（`userMessageBg` 卡片、Markdown、`outputPad` 1）；`assistant` → `AssistantMessageComponent`（Markdown、代码高亮、thinking 按 Pi 设置隐藏）；两者剥离 OSC 133 区域标记，因为那属于主转录而非 overlay。
- 工具调用与其结果合并为 Pi 的同一张卡片：`toolTitle` 粗体标题、`toolPendingBg`/`toolSuccessBg`/`toolErrorBg` 背景，默认 10 行、`e` 展开；只有调用或只有结果时仍单独渲染。
- `agent_message`/`event` 保留方向+收据/事件布局，Pi 没有对应语义。
- 间距按 Pi 的 chat 容器规则：每个块一个前导空行、首块除外；user 的前导空行由面板补，assistant 与工具组件自带。工具调用与结果之间不再插入额外空行。
- `agent-detail.ts` 的行缓存从“文本行”改为“组件渲染结果”，仍按宽度与展开状态失效；回填与滚动锚点改用合并前后 `bodyLines` 的行数差，避免配对/间距改变后估算失真。`agentHistoryItemText`/`agentHistoryText` 保留给 `agent_read` 工具卡片。

按键侧：用户反馈 `Shift+↑/↓` 与普通 `↑↓` 行为无差别（都逐行），因此不保留重复绑定，只保留 `↑↓`、`PageUp/PageDown`、`Home/End`。Pi 的 `tuiMode: regular` 用主屏，滚动交给终端自身，`PageUp/PageDown` 可能被终端滚动缓冲或 tmux copy-mode 截走（`tmux send-keys` 注入字节能过，因为它绕过 key table，所以这是环境行为而非代码缺陷）；此时用 `↑↓` 滚动。

`npm run typecheck` 通过，全部 165 项测试通过（新增 1 项原生组件渲染与间距用例）。

真机无模型预览（Pi 0.85.1、tmux、`test/fixtures/tui-preview.ts` 为“检查”Agent 增加了 user/Markdown/工具样本）：

| 检查 | 结果 |
| --- | --- |
| user 消息 | `userMessageBg` 背景卡片、加粗 Markdown、列表正常 |
| assistant 消息 | `## 检查结论`、```ts 代码块与语法高亮、中文正常 |
| 工具卡片 | 调用与结果合并为一张 `toolSuccessBg` 卡片，标题出现一次 |
| 条目间距 | 块之间有空行，与 Pi 主对话一致 |
| 协调消息 | 仍为 `检查 → Self  delivered` 方向+收据布局 |
| `e` | 展开后行数增加，状态显示 `expanded` |

预览进程正常退出，本轮只发送 UI 按键，没有模型调用。

## 保留的边界

- 实机渲染证据来自终端文本与 ANSI 捕获，不包含跨终端应用、Linux 或所有自定义主题的视觉验收。
- fork 标识、异常路径、八工具分支由自动化覆盖；没有把合成预览当作真实模型协作或实际 fork 所有权恢复证据。
- 原生历史仍整文件读取。详情面板只按需读取所选 Agent，并缓存已渲染条目；只有工作中的 Agent 才轮询，且用文件 mtime/size 与注册表条数门控。可见文本仍受原有截断与过滤边界限制。
- 详情面板复用 Pi 原生消息组件，因此跟随全局主题与 `outputPad` 默认值；扩展无法读取用户的 `outputPad` 设置，目前固定为 1。
- 旧 `display: false` 来信不改写、不重投，通过对话列表读取。工具结果是调用时快照，不随实时收据变化。
- 当前 UI 只读，不能发送消息或执行 interrupt、close、resume；现有工具合同保持不变。空闲与投递状态都不表示业务成功。
