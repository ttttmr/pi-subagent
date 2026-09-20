# Child Agent watchdog：工作状态、进展与父级响应告警

状态：**事件一（`3561077`）与事件二均已实施**。事件二为单一 `doneWithinMs` 完成上限（默认 30 分钟，1min–24h），到期未完成向发送方推 `overdue` watchdog 告警，并自动复制同一发送方→接收方有向边的 Watchdog；同一来源的新消息覆盖旧 Watchdog，不同来源独立。

## 核心目标

看门狗不是单纯测量“多久没有 token”，而是帮助父 Agent 判断子 Agent 的三件事：

1. **进程是否仍然活着**：RPC/bridge 是否仍连接，是否已经退出或进入 unknown；
2. **是否真的在干活**：当前是否处于 generating、tool、compacting、retrying，以及这些状态是否还有进展；
3. **是否处理并回应父级消息**：父级消息是否被读取、是否触发了回合、回合是否 settle，以及是否观察到子 Agent 发回父级的消息。

因此最终报告的是“健康状态与证据”，而不是简单的 `stall: true/false`。

## 两类异常事件

### 事件一：程序性异常（Runtime/Transport Fault）

这是代码可以直接证明的异常，不依赖“任务应该多久完成”的主观政策。当前已经覆盖了大部分：

- 启动失败、model/name metadata mismatch → `spawn_failed` / 创建失败；
- 非预期 RPC 退出 → `exit(unknown)`，并停止后代；
- close 退出确认失败 → `unknown`；
- turn 结束且 provider/model 报错 → `turn_error`；
- 消息 hard failure、drop、delivery unknown → Message status 与回执；
- 持久化失败 → sticky lifecycle failure；
- 父进程消失 → child-side parent watchdog。

事件一已经统一为 `runtime_fault` 生命周期事件和父级通知：

- `rpc_process_error` → `PI_SUBAGENT_RPC_PROCESS_ERROR`；
- `rpc_parse_error` → `PI_SUBAGENT_RPC_PARSE_ERROR`；
- bridge socket 断开 → `PI_SUBAGENT_BRIDGE_DISCONNECTED`；
- control RPC、inbound ack、close 等超时 → 对应的 control/transport fault；
- 未确认 close 的 RPC 退出 → `PI_SUBAGENT_UNEXPECTED_EXIT`；
- `lastRuntimeFault` 会写入 Agent registry，父级只收到 direct-parent 通知，并按连接代际去重同一事故。

`rpc_stderr` 本身只作为进程错误上下文，不单独判定 fault；stderr 必须和进程/RPC 失败关联后才有确定语义。

`agent_end` 已出现但 `agent_settled` 永不出现时，仍不会伪造 `turn_error`。它缺少明确的程序错误证据，需要交给第二类行为/超时观察。

事件一的原则是：能由进程、协议、生命周期或明确错误直接证明，就记录确定原因；不使用 timeout 猜测业务失败。这里的 control timeout 只表示控制面没有在预算内确认，不等价于业务回合失败。

### 事件二：行为侧异常（Policy/Behavior Alert）

这是父 Agent 对子 Agent 的工作约定：是否应该在某个时间内读取、工作、结束回合并回复。代码无法证明“忘记回复”这一主观事实，只能收集证据，再按父级政策判断超时。

行为侧告警不改变 Agent lifecycle，不伪装成 `turn_error`，也不自动杀进程；它只报告“违反了某个父级政策”。

## 当前缺口

现有机制已经能记录 activity、turn_error、消息 accepted/delivered 和进程 exit，但它们分别回答不同问题：

- `delivered` 只证明子 Agent 读取了父级消息，不证明它完成了工作或发回了答案；
- `agent_settled` 证明回合结束，不证明业务上一定回复了父级；
- `turn_error` 覆盖“回合结束且报错”，不覆盖永不 settle 的卡死；
- RPC 进程保持连接也不等于模型或工具仍在取得进展。

典型故障是：父级消息已送达，子 Agent 进程仍 alive，但模型请求、工具或内部回合永远没有进展，父级只能看到 `open`，无法判断应该继续等待还是介入。

## “回应父级”语义边界

当前 message-only 合同没有 `replyTo`、task 或业务完成字段，子 Agent 发给父级的 `agent_send` 也没有和某一条父级消息建立强关联。因此系统目前**不能严谨断言“某条父级消息已经得到业务回复”**。

第一阶段只报告可直接观测的证据：

- `message read`：父级消息已被子 Agent 读到；
- `turn settled`：读到消息后的一轮已结束；
- `reply observed`：子 Agent 后续确实向父级发送过消息，但不宣称这是某条请求的正式 reply；
- `no reply observed`：在指定观察窗口内没有看到 outbound message，只作为诊断提示，不作为失败结论。

如果未来要保证逐消息 request/reply，就需要单独设计并批准新的相关协议；本看门狗不偷偷引入任务语义。

## 健康判断模型

每个活跃子 Agent 的诊断状态由四组证据组成，而不是一个总计时器：

```text
process: connected | exited | unknown
turn: idle | generating | tool | compacting | retrying
progress: lastProgressAt + current silence duration
parentMessage: pending | read | settled | reply-observed
```

其中：

- `process` 来自 runtime/bridge 生命周期；
- `turn` 和 `progress` 来自 Pi 原始 session events；
- `parentMessage` 复用现有 MessageRecord、delivered/settled 事件和 outbound message 观察；
- 只有 `generating/tool/compacting/retrying` 的无进展状态启动 stall timer；idle 进程不会因为存活太久而报警。

最终通知要说明是哪一组证据触发了告警，例如“父级消息已读，但 generating 已 12 分钟无进展，尚未观察到回复”，而不是笼统地说“Agent 卡住”。

## 时间指标与传递方式

需要的时间点只有四个：

- `sentAt`：父级消息被接受并持久化的时间（`MessageRecord.createdAt`）；
- `readAt`：子 Agent 的 `delivered` 事件时间（`MessageRecord.readAt`）；
- `settledAt`：`agent_settled` 的时间；
- `deadlineAt`：当前 Watchdog 周期的截止时间；首次为 `sentAt + doneWithinMs`，每次到期告警后自动推进一个 `doneWithinMs` 周期。

内部时长计算使用单调时钟，避免系统时间回拨；持久化和通知使用 ISO wall-clock 时间。

时间策略只有一层：**父级在发消息时给出的完成上限** `doneWithinMs`。“这件事交给你，上限这么久做完”——父级比系统更清楚任务量级：长 build/test 设一小时，简单问答设十五分钟。系统不猜任何 activity 的“合法静默时间”，所以不存在按状态分档的阈值表。

这个上限随 `MessageRecord` 一起持久化，路径为：

```text
agent_send({ doneWithinMs }) / agent_create({ message, doneWithinMs })
  → SendInput.doneWithinMs
  → MessageRecord.doneWithinMs
  → read / settled 观察
  → 到期未完成 → 父级 watchdog 通知
```

它必须有上下限并由 manager 校验；允许父级为长任务放宽上限，但不允许 `Infinity` 或负数。只有父→后代委派消息保存并使用这个上限；子→父的结果报告不启动 Watchdog。同一发送方→接收方边上只有最新消息的 Watchdog 生效，因此后续 `agent_send` 可以用新的周期替换旧周期。

不设 `doneWithinMs` 的消息没有任何计时——不发明父级没有表达的政策，避免对闲聊式消息告警疲劳。

## 为什么"创建时的总时间额度"不够

用户提出的初始想法是创建时给一个总时间额度。它不成立，原因是额度绑错了对象：

- 额度若绑在 **agent 生命周期**上，但卡死发生在 **某个回合**里。创建成功、来回几轮之后某次 `agent_send` 触发的新回合卡住——创建时那把计时器早已过期或已被判为"正常"。
- 长期存活、平时 idle 的 agent（例如常驻助手）会被"总时长"误杀。
- 它把"进程存活时长"与"回合是否有进展"混为一谈。

结论：额度必须绑在 **父→后代委派任务（消息）** 上，而不是进程寿命。向下的 `agent_send` 保存独立上限，但活动计时按发送方→接收方有向边维护；新消息可以给同一边换成更短或更长的周期。向上的 child→parent 报告不进入 Watchdog。

## 事件二具体设计（已实施）

### 组件

只有一个检测器：`AgentManager` 持有的 `MessageDeadlineWatchdog`（`src/core/watchdog.ts`）。所有 send（root→child、child→parent、child→child）都汇聚到 `manager.send`；Watchdog 以发送方→接收方有向边为 key，新消息替换该边旧 Watchdog，多个来源互不覆盖。`delivered`/`settled` 生命周期事件也在这里汇合——manager 是唯一能同时看到"消息被接受""消息被读""回合结束"三份证据的位置。runtime 层完全不动。

### 语义

- `doneWithinMs` = "把这件事交给你，上限这么久内回复"。首次 deadline = `createdAt + doneWithinMs`，**从发送时刻起算**，包含排队等待时间；到期告警后自动延期同样的周期，直到回复或终止。父级的期望是"我发出后这么久内收到你的回复"。
- **完成的判据**：收到回信——接收方读消息后（`readAt` 存在）向发送方发出任何消息，即 `doneAt` + 解除计时。判据是回复而不是 settle：子 Agent 可以把活转给自己的 subagent 再 idle 等待，回合结束不代表委派有了交代，回消息才算。覆盖所有形态：
  - 排队未读到期 → 告警"仍未读"，附当前 activity（queued behind turn / unconfirmed）；
  - 已读未回到期 → 告警"已读 X 但无回复"，附当前 activity/state；
  - 读后回信 → 解除计时（以回信 accept 入库为准，不要求送达；回信先于 readAt 入库时由 read 落库反向补判）；未读消息不被回信解除（回信与未读消息无因果关系）；
  - 读后 turn_error → 解除直接父级名下计时（父级已由事件一单独唤醒，不重复告警）；其他 owner 与未读消息保留计时；
  - `agent_interrupt` 成功 → 解除调用方名下未完成计时（调用方已手动接管）；其他 owner 的计时保留、到期各自告警；
  - `agent_close` 成功 → 解除调用方名下、目标子树内已读取消息的计时，并持久化 `completionCancelledAt`；消息仍保持 delivered；
  - 消息 dropped/failed → 解除计时，由投递状态通道负责；unknown 保留计时（投递未决，到期仍告警）；
  - Agent 停止/退出 → 到期仍告警"已停止未回复"，runtime_fault 另有自己的通知。
- 每次 `agent_send` / `agent_create` 的初始 `message` 都可带独立上限。未显式设置时使用 **30 分钟系统默认值**（`DEFAULT_DONE_WITHIN_MS`）——每条被委派的消息都受监管，父级只为非典型任务调大或调小。
- **校验**：整数，60_000 ≤ v ≤ 86_400_000（1 分钟–24 小时）。非法值 `WATCHDOG_BUDGET_INVALID`。
- **路由**：告警发给**向下委派消息的发送方**（fromAgentId）——谁设上限谁收告警；向上的 child→parent 报告没有告警。
- **同一发送方→接收方 Watchdog 每个周期告警一次**；每次到期自动复制并推进 deadline，直到回复、终态、关闭或被同一来源的新消息覆盖。

### 持久化

- `message.doneWithinMs` — decode 校验范围内整数；用于首次及每次自动延期的周期。
- `message.deadlineAt` — 当前有向边 Watchdog 的持久化截止时间。
- `message.readAt` — `delivered` 时写入的 ISO 时间；`updatedAt` 不可靠（后续告警写入会覆盖），需独立字段。
- `message.completionCancelledAt` — 调用者通过 `agent_close` 取消已读取消息完成等待的 ISO 时间；restore 不重新 arm。
- `message.deadlineAlertedAt` / `message.deadlineAlertCount` — 最近一次告警时间与自动延期次数。
- **restore**：manager 构造后按发送方→接收方有向边只恢复最新消息的 Watchdog：未到期按剩余时间重排；已到期且发送方有 runtime 时补发并自动延期；已满足/取消/终态的边不恢复。

### 告警通道

- `WatchdogAlertReceipt { toAgentId, childAgentId, childName?, alertKind: "overdue", message, alertCount?, observedAt, messageId, deadlineAt, waitedMs, readAt?, activity?, agentState? }`。
- `AgentRuntime.deliverWatchdogAlert?` — RootRuntime 进自己的 MessageBox；NativeProcessRuntime 经 bridge `watchdog_alert` 帧发给 child extension。
- 注入 `pi-subagent-watchdog` customType，`display: true`，`deliverAs: "followUp"`，批末 `triggerTurn: true`。
- 文案明确"超出上限未完成"而非失败结论，附名称、ID、已读/未读证据、当前 activity/state、`agent_status`/`agent_read` 建议。
- `kind` 预留扩展位（如未来加 stall），本期只有 `overdue`。

### 测试接缝

`MessageDeadlineWatchdog` 构造接收 `now()`、`schedule`/`cancel` 注入；manager 构造加可选参数，测试用手动时钟。不依赖真实等待。

### 明确不做

- **不做 activity 分档阈值 / 无进展检测**：系统猜不到任务该跑多久，上限由父级给；无上限的消息不计时。
- **不自动 interrupt**：告警只到发送方，保持"代码管生命周期、模型决定工作"。
- **不加 `replyTo`**：完成判据是"收到回信"（任意回传消息，读后发生即算），不需要逐条回复关联协议。
- **不做 replyWithin/readWithin 双预算**：一个 deadline 已覆盖"没读"和"没做完"两种未完成，证据在告警文本里区分。
- **告警不改 status/activity/state**：与 `turn_error`、`runtime_fault` 同级的诊断，不是结论。

## 改动面（实施时）

| 文件 | 内容 |
|---|---|
| `src/core/types.ts` | `WatchdogAlertReceipt`；`MessageRecord.doneWithinMs`/`deadlineAt`/`readAt`/`completionCancelledAt`/`deadlineAlertedAt`/`deadlineAlertCount`；`SendInput.doneWithinMs`；上下限常量；`AgentRuntime.deliverWatchdogAlert?` |
| `src/core/watchdog.ts`（新） | `MessageDeadlineWatchdog`：按 source→target edge arm/disarm/自动延期/restore，注入式时钟 |
| `src/core/manager.ts` | `delivered`/`settled`/消息终态接入 deadline watchdog；到期 → `notifyWatchdogAlert`（发消息发送方） |
| `src/core/state.ts` | `acceptMessage` 接收 `doneWithinMs` 并持久化 `deadlineAt`；`markMessageDelivery` 写 `readAt`；`markDeadlineAlerted` 自动延期/计数；decode 校验 watchdog 字段 |
| `src/bridge/protocol.ts` | `message` 帧可选 `doneWithinMs`；`child_create` 顶层可选 `doneWithinMs`；新 `watchdog_alert` 帧 + 校验 |
| `src/tool-contract.ts` | `AgentSendParameters.doneWithinMs`、`AgentCreateParameters.doneWithinMs` |
| `src/core/receipt.ts`、`src/extension.ts`、`src/child-extension.ts` | `pi-subagent-watchdog` 注入；child `agent_send`/`agent_create` 透传 `doneWithinMs` |
| `src/rpc/agent-runtime.ts` | 仅加 `deliverWatchdogAlert`（一行转发，同 `deliverRuntimeFault`） |
| `src/ui/agent-renderers.ts` | `pi-subagent-watchdog` 告警卡片 |
| `skills/agent-coordination/SKILL.md`、README、design | `doneWithinMs` 语义、告警含义、不自动杀 |
| `test/watchdog-deadline.test.ts`（新） | 确定性 oracle |

## 确定性 oracle（实施时）

- 父→后代带 `doneWithinMs` 的消息：上限内收到回信 → 无告警，`doneAt` 落库。
- 子→父的结果报告（即使输入显式带 `doneWithinMs`）只投递、不持久化完成上限、不告警。
- 上限内只 read + settled（无回信）→ 到期仍告警：idle 等待自己的 subagent 不算完成。
- 到期未读 → `overdue` 告警，文案含"未读"证据与当前 activity；`deadlineAlertedAt`/`deadlineAlertCount` 落库，Watchdog 自动延期。
- 已读未回到期 → `overdue` 告警，含 readAt、已等待时长、当前 activity/state；后续周期继续告警。
- 回信晚于已读时刻 → 解除计时；回信早于已读（readAt 不存在或 createdAt < readAt）→ 不解除；回信先于 readAt 入库 → read 落库反向补判。
- 读后 turn_error → 直接父级名下计时解除，不告警；其他 owner 与未读消息保留计时。
- `agent_interrupt` 成功 → 调用方名下未完成计时解除；其他 owner 保留。
- `agent_close` 成功 → 调用方名下、目标子树内已读取消息的计时解除，`completionCancelledAt` 落库。
- dropped/failed 终态 → 解除计时，不告警；unknown 保留计时。
- 告警发给消息发送方（非直接父级概念）；发送方无 runtime 时不写 `deadlineAlertedAt`，留给 restore 重试。每次成功续期递增 `deadlineAlertCount`。
- 同一 source→target 边每个周期告警一次；告警后自动延期，回信仍补记 `doneAt`（alerted, replied later）。
- restore：每条有向边只恢复最新消息；未到期重排、到期补发并自动延期、已满足/终止不恢复。
- 越界/非整数 `doneWithinMs` → `WATCHDOG_BUDGET_INVALID`，不产生消息。
- 通知 `triggerTurn: true`、`display: true`；不触发任何 abort/close；不改 `message.status`。

## 已决与待决

已决（用户批准）：单一 `doneWithinMs` 参数；无 activity 分档阈值；无 replyTo/双预算；完成判据=收到回信（settle 不算；interrupt 解除调用方名下、turn_error 解除直接父级名下）；不自动 interrupt 子进程；上下限 1min–24h；未显式设置时使用 30 分钟默认值。

## 授权边界

已实施。提交与推送仍需用户授权。
