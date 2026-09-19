# Stall watchdog plan：卡死 Agent 的无进展告警

状态：**未实施，方案记录**。用户 2026-09-19 决定单独推进。本文件只记录设计与待决问题，不改变现有合同；实施需另行批准。

## 问题

子 Agent 有两种"不回消息"，现有机制只覆盖了第一种：

1. **出错结束** —— 已有 `turn_error` 覆盖。子进程 `agent_end` 带 `stopReason: "error"`，`agent_settled` 时父级收到通知（见 [turn-error-plan](turn-error-plan.md)）。
2. **卡死** —— **完全没有覆盖**。回合永远不 settle，`agent_end` 永不触发，因此没有任何事件、没有通知，父级无限等待。慢 provider 挂起、进程假活、工具僵住都属于这一类。

后果与 turn-error 事故同构：父级把 `open + idle` 误读为"还在工作"，双边死锁，直到有人手动介入。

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
- `compaction_start` / `compaction_end`
- `agent_start` / `agent_end` / `agent_settled`

规则：

- 每个**进展事件**刷新 `lastProgressAt`。
- 处于 busy（`generating` / `tool` / `compacting` / `retrying`）且 `now - lastProgressAt > 阈值` → 发出一次 `stall` 生命周期事件。
- `agent_settled` / `agent_end` → 回合结束，解除计时。
- **每个静默期只告警一次**；进展恢复后重置，之后再卡会再次告警（新事件）。

父级收到的是**通知，不是自动动作**：

- 注入一条系统消息到父级会话（`triggerTurn` 唤醒），文案类似
  `Agent may be stalled: <name> (<id>) · no progress for 12m · last activity: generating · inspect with agent_status / agent_read`；
- `AgentRecord` 记 `lastStall { silentForMs, activity, observedAt }`，`agent_status` 可见；
- **不自动 abort、不自动 close**。长构建、长工具、慢 provider 都可能是合法静默，误杀比多看一眼更糟。父级看到告警后自行决定 `agent_interrupt` 还是 `agent_send`。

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
