# Child Agent watchdog：工作状态、进展与父级响应告警

状态：**事件一已实施，事件二未实施**。本文件继续记录行为 Watchdog 的设计与待决问题；事件二实施需单独推进。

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

时间不能只用一个 `timeout` 表示。至少保留这些时间点：

- `sentAt`：父级消息被接受并持久化的时间；
- `readAt`：子 Agent 的 `delivered` 事件时间；
- `turnStartedAt`：Pi 发出 `agent_start` 的时间；
- `lastProgressAt`：最近一次有效 session progress event 的时间；
- `settledAt`：`agent_settled` 的时间；
- `replyObservedAt`：观察到子 Agent 向父级发送消息的时间。

内部时长计算使用单调时钟，避免系统时间回拨；持久化和通知使用 ISO wall-clock 时间。父级看到的是“已静默多久/消息已等待多久”，而不是依赖客户端自己计算的绝对截止时间。

时间策略分成两层：

1. **系统健康阈值**：generating/tool 等 activity 的无进展阈值，由 watchdog 的全局默认值控制。不能由目标 Agent 关闭或无限调大，否则被监控对象可以自行隐藏卡死。
2. **父级请求预算**：父级在发送一条确实期待回复的消息时，可以在 `agent_send` 增加可选的 watchdog 配置：
   - `readWithinMs`：消息被接受后，期望多久内被子 Agent 读取；
   - `replyWithinMs`：消息被读取后，期望多久内观察到回合结束/回复证据。
   这两个值都是消息级预算，不是进程总寿命，也不替代无进展检测。

这个请求预算应随 `MessageRecord` 一起持久化，路径为：

```text
agent_send({ watchdog: { readWithinMs, replyWithinMs } })
  → SendInput.watchdog
  → MessageRecord.watchdog
  → delivered/read/settled/reply 观察
  → 父级 watchdog 通知
```

它必须有上下限并由 manager 校验；允许父级为长任务放宽“期望回复时间”，但不允许传 `Infinity`、关闭系统 stall 检测或让目标 Agent 自己修改自己的安全阈值。创建 Agent 时不传总 timeout，因为那会再次把回合预算错误地绑定到 Agent 生命周期。

当前 message-only 合同没有逐消息 `replyTo`，所以 `replyObservedAt` 只能表示“观察到 outbound message”，不能严格证明它就是该请求的业务回复。若以后需要强保证，应单独增加轻量 request/reply 关联协议，而不是把相关性藏进 watchdog。

## 为什么"创建时的总时间额度"不够

用户提出的初始想法是创建时给一个总时间额度。它不成立，原因是额度绑错了对象：

- 额度若绑在 **agent 生命周期**上，但卡死发生在 **某个回合**里。创建成功、来回几轮之后某次 `agent_send` 触发的新回合卡住——创建时那把计时器早已过期或已被判为"正常"。
- 长期存活、平时 idle 的 agent（例如常驻助手）会被"总时长"误杀。
- 它把"进程存活时长"与"回合是否有进展"混为一谈。

结论：额度必须绑在 **turn** 上。每次从 idle 进入 generating 视为新回合、新计时。

## 建议设计：按回合的无进展看门狗

核心信号是**进展心跳**。子进程 RPC 已对每个 session 事件输出 JSON（`rpc-mode.js` 对 session 事件统一 `toJsonEvent`），`NativeProcessRuntime.rpc.onEvent` 已能收到，目前只把其中几个映射成 activity。可用作心跳的事件：

- `message_update`（每个 token/delta）
- `tool_execution_start` / `tool_execution_end`
- `auto_retry_start` / `auto_retry_end`
- `auto_compaction_start` / `auto_compaction_end`
- `agent_start` / `agent_end` / `agent_settled`

规则：

- 每个**进展事件**刷新 `lastProgressAt`。
- 处于 busy（`generating` / `tool` / `compacting` / `retrying`）且 `now - lastProgressAt > 阈值` → 发出一次 `stall` 生命周期事件。
- `agent_settled` → 回合结束，解除计时；`agent_end` 只作为回合末消息/错误缓冲事件，不单独解除计时。
- **每个静默期只告警一次**；进展恢复后重置，之后再卡会再次告警（新事件）。

父级收到的是**通知，不是自动动作**：

- 注入一条系统消息到父级会话（`triggerTurn` 唤醒），文案类似
  `Agent may be stalled: <name> (<id>) · no progress for 12m · last activity: generating · inspect with agent_status / agent_read`；
- `AgentRecord` 记 `lastStall { silentForMs, activity, observedAt }`，`agent_status` 可见；
- **不自动 abort、不自动 close**。长构建、长工具、慢 provider 都可能是合法静默，误杀比多看一眼更糟。父级看到告警后自行决定 `agent_interrupt` 还是 `agent_send`。

## 实施设计草案

### 回合状态与心跳

看门狗放在 `NativeProcessRuntime`，因为它是唯一同时拥有原始 Pi RPC 事件和子进程生命周期的层；`AgentManager` 只消费一个新的 `stall` 生命周期事件，不自行轮询子进程。

每个 runtime 维护一个当前回合状态：

```text
idle
  └─ agent_start → generating
       ├─ tool_execution_start → tool
       ├─ auto_compaction_start → compacting
       └─ auto_retry_start → retrying
```

以下事件刷新进度并重新计算截止时间：

- `agent_start`：开启一轮并立即记一次进展；
- `message_update`：token/delta 心跳；
- `tool_execution_start` / `tool_execution_end`；
- `auto_compaction_start` / `auto_compaction_end`；
- `auto_retry_start` / `auto_retry_end`。

`agent_end` 只记录回合末消息，`agent_settled` 才终止看门狗并清理 timer。这样可以覆盖“有 `agent_end` 但永远没有 settle”以及“工具开始后永不结束”两类静默。`rpc_exit`、close 和 runtime 替换也必须清理 timer。

每个静默期只允许一次 `stall`；收到下一次进展后解除告警状态，之后再次静默可以再次告警。未知 RPC 事件、stderr、控制 RPC 响应不算进展，避免把“进程仍能响应控制面”误判为业务回合有进展。

### 定时器与测试接缝

使用按截止时间重置的 one-shot timer，而不是固定 interval。每次状态或进展事件到达时取消旧 timer，并按当前 activity 的阈值重新安排。看门狗构造接收 `now`、timer scheduler 和阈值表的可替换实现，生产环境使用真实时钟，测试使用手动 scheduler，不依赖真实等待。

默认只提供全局常量；不增加 `agent_create` 的 per-Agent timeout，也不把超时写入 Agent 身份配置。这样每个后续回合都能使用一致规则，且不会把进程寿命误当作回合寿命。

### 事件与通知路径

1. `NativeProcessRuntime` 超时后发出 `{ type: "stall", activity, silentForMs, lastProgressAt, observation }`；runtime 自己不 abort/close。
2. `AgentManager.handleRuntimeEvent` 调 `StateCore.markStall`，追加 `lastStall`，并通过现有直接父级路由调用 `deliverStall`。
3. `RootRuntime` 和 `NativeProcessRuntime` 都实现 `deliverStall`：前者直接进自己的 `MessageBox`，后者经 bridge 发送给子 Agent。
4. root/child extension 把 bridge 消息渲染为 `pi-subagent-stall` 自定义消息，`deliverAs: "followUp"`，最后一条消息带 `triggerTurn: true`，不伪造 `MessageRecord`，不改变 queued message 语义。
5. `lastStall` 作为普通 Agent 快照持久化；restore 只恢复历史告警，不重新启动 timer 或重复通知。

通知内容必须明确是“可能卡住”而不是失败结论，并包含 Agent 名称/ID、当前 activity、静默时长、最近进展时间及 `agent_status` / `agent_read` 建议。通知投递失败只保留状态，不影响 runtime 生命周期。

### 与现有活动状态的关系

watchdog 只观察 runtime 的回合事件；`agent_status` 仍显示真实的 `activity`。`stall` 不把 Agent 改成 error/idle，也不改变 send 的 accepted/delivered 语义。它是独立的历史诊断字段，父级收到通知后再决定是否调用 `agent_interrupt` 或发送消息。

## 阈值方案（待定）

| 方案 | 行为 | 优点 | 缺点 |
|---|---|---|---|
| A. 单一阈值 | 任何 busy 状态静默超时即告警 | 简单 | 长工具（如 20 分钟 build）误报 |
| B. 工具感知（推荐） | `generating` 静默 > 5 分钟告警；`tool` 静默 > 30 分钟告警 | 贴合真实卡死（挂起多在生成期） | 两个常量 |
| C. 创建时传入 | 创建参数带 timeout | 每任务可调 | 覆盖不到后续回合 |

## 改动面（实施时）

| 文件 | 内容 |
|---|---|
| `src/core/types.ts` | `RuntimeLifecycleEvent` 加 `stall`；`StallReceipt`；可选 `deliverStall?` |
| `src/rpc/agent-runtime.ts` | 进展时间戳 + 看门狗定时器；可用 `spawnRpc` 接缝测试，无需真实模型 |
| `src/core/manager.ts` | 处理 `stall` → 记录 + 通知直接父级（复用 `notifyTurnError` 的路由模式） |
| `src/core/state.ts` | `markStall`；decode/restore 保留 `lastStall` |
| `src/core/receipt.ts`、`src/extension.ts`、`src/child-extension.ts` | `pi-subagent-stall` 通知注入 |
| `src/ui/agent-renderers.ts`、`src/ui/agent-detail.ts` | 告警卡片 + 详情显示 |
| `skills/agent-coordination/SKILL.md`、README、design | 说明"卡死会告警、需人工检查、不会自动杀" |
| `test/stall.test.ts` | 确定性 oracle |

## 确定性 oracle（实施时）

- busy 且静默超阈值 → 一次 `stall` 事件 + `lastStall` 落 state + 直接父级收到通知。
- 静默期内有进展事件 → 不告警，计时重置。
- 同一静默期不重复告警；恢复进展后再卡 → 再次告警。
- `agent_settled` → 解除计时，不告警。
- 孙级 stall → 通知直接父级而非 root。
- idle 的 agent 不告警（额度绑回合，不绑进程存活）。
- restore 后 `lastStall` 保留。
- 通知 `triggerTurn: true`、`display: true`；不触发任何 abort/close。

## 待决问题

1. 阈值方案选 A / B / C（倾向 B），具体数值？
2. 是否在连续多次 stall 或极长时间后升级为自动 `interrupt`（只暂停、保留会话与队列）？倾向**先不自动**，只告警，保持"代码管生命周期、模型决定工作"的边界。
3. 是否给 `agent_create` 增加可选 `timeout` 覆盖？按简单优先倾向先不加，用全局默认 + 环境变量做测试接缝。

## 授权边界

未实施。实施前需用户批准；不 commit / push；不改全局配置；不修改其它项目。
