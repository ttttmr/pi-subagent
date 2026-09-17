# Agent TUI 可观察性设计与实施计划

状态：用户已批准并实现极简展示及八工具专用模板。验证结果见[验证记录](validation/tui.md)。功能基线为 `9492e3c`，批准计划为 `3c2b0c0`。协调合同以 [Agent-only 设计](design.md) 为准。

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

状态只显示一个：`open` 时显示 activity，否则显示生命周期。后台状态通知合并后自动刷新，不抢输入焦点，不读取 session 文件。

## 二、主对话消息与工具

来信、发送和查看器消息共用方向、收据、正文布局：

```text
Self → Review                              accepted
请检查恢复边界。
```

默认隐藏 ID、时间和 `followUp`，非默认模式显示 `steer`。长正文有界折叠，失败原因不随正文隐藏。展开显示技术信息。`accepted` 仅表示接受，`delivered` 仅表示进入上下文，不表示已读或完成；`failed`、`unknown` 分别强调失败与不确定。

实际当前会话来信通过 `pi-subagent-message` renderer 展示，显式使用 Pi 原生 Box 消息背景及与工具相同的横纵各一格内边距。自定义消息 renderer 会替换 Pi 默认容器，而工具 renderer 仍由原生工具容器包裹，因此不为八工具重复嵌套卡片。不另注入一条模型消息，不重投旧消息或修改旧会话。子孙内部沟通只在查看器中读取。

八工具使用独立模板：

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

## 三、`/agents` 查看器

宽屏树和详情并排，窄屏在树与详情间切换。标题不再重复 self/view 身份；树选中项标记当前查看对象，窄屏详情标题保留所选名称。Self 始终绑定当前会话，而非当前选中节点。

| 页 | 默认内容 | `e` 展开 |
| --- | --- | --- |
| Info | 一个状态、存在的父子关系、退出原因 | 完整 ID、模型、思考级别、目录、观察时间、session 路径 |
| Messages | 收发方向、正文、最新收据及失败原因 | ID、时间、模式、完整正文 |
| History | 可见 user/assistant、工具调用/结果、事件 | 工具 payload、历史时间及消息技术信息 |

不显示 `Parent: none`、`Children: none`、`Stop reason: none` 等空字段。

- 使用注入 keybindings：方向键导航或滚动，Tab 切换区域，Esc 返回/关闭；1/2/3 页签、n/p 分页、r 刷新、e 详情、f 筛选。
- 保留选择、各 Agent 浏览位置和编辑器草稿；新消息不抢滚动位置。查看器不跟踪已读/未读，只展示状态与收据；`r` 仅用于重读对话页。
- 消息每页 10 条并按 messageId 合并收据；历史每页 30 项，按需读取，仅缓存一页正文。
- 保留 closed/stopped 节点记录；tree 默认只在 `closed: hide` 下裁剪，fork 标记 historical 且默认不筛。缺失历史、读取错误、截断均显式呈现。
- 不显示 hidden reasoning 或原始 RPC；可见工具文本可能含用户打印的敏感信息，不宣称全面脱敏。

### 状态筛选

筛选只作用于关系树，不改 Messages/History 页，不做排序。六个生命周期状态各有一个三态值 `any / only / hide`，与 `agent_list` 的 `states`（选择）和 `excludeStates`（排除）同一语义；三态单行不会产生“同时只选又排除”的矛盾条件。

- `f` 打开筛选面板（复用 Pi 的 SettingsList 与主题），空格/回车循环当前行，`x` 一键清空，Esc 返回树。宽屏面板占详情栏、树保留在左栏以实时看到筛选效果；窄屏面板替换正文。面板以 `[Filter]` 标记焦点。标题显示 `filter · hide closed`、`filter · only open` 之类的固定顺序标签，为空时显示 `filter · all`。
- 默认值：live 会话 `closed: hide`（与之前 `c` 的行为一致），fork 全 `any`。筛选随查看器打开存在，不落盘、不传给模型工具。
- 结构行：自身不匹配但有可见后代的节点以 dim 保留，`only` 筛选不会让匹配项变成孤儿；折叠只隐藏后代，不会把整棵有匹配的子树拿走。
- 选中项：改筛选条件时选中项先迁移到自身、最近的匹配祖先或首个可见匹配行，所以树里看到的就是筛选结果；节点自身发生状态变化时不隐藏，直到选中项移开。没有任何匹配时显示 `No agents match the filter · f to change`，选中项保留供右侧详情继续使用。

## 实施与验证

1. 状态订阅及只读投影 → 提交后通知、异常隔离、收据去重、释放订阅。
2. 消息与八工具模板 → 部分参数、失败/旧结果、名称冲突、调用结果去重、快照稳定、中文宽度。
3. 概览 → 四种父子关系组合、隐藏兄弟/孙级、无计数、有限行高、后台刷新。
4. 查看器 → 导航、折叠/展开、分页、滚动保留、只读历史、异常提示、状态筛选与选中迁移。
5. `npm run typecheck`、`npm test`，以及 tmux 中的真实 Pi TUI 宽窄布局、消息、原生工具容器验收。
6. 更新 README 和验证记录；原始捕获和合成会话只写忽略的 `.local/`。

代码集中在 `src/ui/agent-format.ts`、`agent-messages.ts`、`agent-renderers.ts`、`agent-tui.ts`、`agent-viewer.ts`。core 只增加状态订阅及消息计数/分页查询。`ctx.mode === "tui"` 保护交互 UI；session shutdown/reload/switch 释放订阅、计时器及查看器。

本轮不重跑真实模型协作；合成树只验证 UI，不作为进程协调证据。Linux、四进程组合及历史整文件读取限制仍保留。
