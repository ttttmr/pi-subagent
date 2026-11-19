# Agent 回复 Watchdog：工作状态、进展与回复告警

状态：**已实施**。Watchdog 不是进程杀手，也不是任务成功判断器；它只监测一条明确要求回复的消息是否在约定时间内得到关联回复。

## 核心语义

所有方向的协作消息都使用同一合同：

```ts
agent_send({
  agentId,
  text,
  expectsReply: true,
  replyWithinMs: 20 * 60 * 1000,
  replyToMessageId?: requestId,
})
```

- `expectsReply`：是否要求接收方之后发回关联结果，默认 `false`。
- `replyWithinMs`：相对回复时长，1 分钟–24 小时；`expectsReply: true` 且省略时默认为 20 分钟。
- `replyToMessageId`：最终回复所完成的请求 ID。进度消息不填写它，因此不会解除请求 Watchdog。
- `replyDueAt`：持久化的绝对应答时间点，首次为 `createdAt + replyWithinMs`；告警后按同一周期自动推进。
- 每条要求回复的消息按 `messageId` 独立维护 Watchdog；同一方向的新消息不会覆盖旧请求。

接收方收到消息时可看到 `messageId`、发送方、正文、`createdAt`、`expectsReply`、`replyWithinMs` 和 `replyToMessageId`。这使它可以明确区分请求、进度报告和最终回复。

## 处理流程

```text
send
  → StateCore.acceptMessage
  → 持久化 expectsReply / replyWithinMs / replyDueAt
  → expectsReply=true 时按 messageId arm
  → 投递给目标 runtime

progress（expectsReply=false，无 replyToMessageId）
  → 只投递，不解除任何请求

final reply（replyToMessageId=requestId）
  → 校验请求来自当前接收方且 expectsReply=true
  → 请求已读后写入 doneAt 并 disarm 对应 messageId
  → 回复早于 readAt 时，在请求 read 事件到达后补判

timeout
  → 向原消息发送方推送 watchdog_alert
  → 持久化 replyAlertedAt / replyAlertCount
  → 推进 replyDueAt，并重新 arm 同一 messageId
```

Watchdog 只产生诊断告警，不改变 Agent 的 `state`/`activity`，不调用 interrupt/close，也不杀进程。告警文案区分“仍未读”和“已读但未收到关联回复”，并附当前 Agent activity/state。

## 生命周期边界

- `failed` / `dropped`：解除对应请求 Watchdog。
- `unknown`：投递结果未确定，继续保留 Watchdog。
- `agent_interrupt`：解除调用方自己发出的未完成回复请求；其他发送方的请求不受影响。
- `agent_close`：解除调用方发出的、目标子树内已读取请求，并持久化 `completionCancelledAt`。
- turn/provider error：只解除已读的直接父级回复请求，因为父级已经收到独立错误通知；其他请求继续计时。
- `dispose`：取消内存计时器；下次 restore 会从持久化记录恢复所有仍有效的请求。

## 持久化与兼容

新记录使用：

- `expectsReply`
- `replyWithinMs`
- `replyToMessageId`
- `replyDueAt`
- `replyAlertedAt`
- `replyAlertCount`

旧 v2 记录中的 `doneWithinMs`、`deadlineAt`、`deadlineAlertedAt` 和 `deadlineAlertCount` 仍可读取并映射到新字段；新写入只使用新名称。旧记录没有 `expectsReply` 时，只要存在旧回复时长，就按历史请求兼容恢复。由于旧版本按 sender→recipient edge 覆盖 Watchdog，兼容恢复会对带旧字段的记录按 edge 只保留最后一条；新格式消息仍按 `messageId` 独立恢复，混合记录互不覆盖。

## 协议和实现位置

| 文件 | 责任 |
|---|---|
| `src/core/types.ts` | `expectsReply`、`replyWithinMs`、`replyToMessageId`、回复时间点和告警类型 |
| `src/core/state.ts` | 合同校验、请求关联校验、持久化与旧字段兼容 |
| `src/core/watchdog.ts` | 按 `messageId` arm/disarm/restore/自动续期 |
| `src/core/manager.ts` | 关联回复、读后补判、告警和生命周期解除 |
| `src/bridge/protocol.ts` | message/inbound_message/child_create/watchdog_alert 字段校验 |
| `src/rpc/agent-runtime.ts` | 将完整消息语义转发给 child |
| `src/extension.ts`、`src/child-extension.ts` | 工具参数、来信详情和 bridge 透传 |
| `src/tool-contract.ts` | `expectsReply`、`replyToMessageId`、`replyWithinMs` schema |
| `skills/agent-coordination/SKILL.md` | 请求、进度、最终回复的使用方式 |
| `test/watchdog-deadline.test.ts` | 超时、续期、精确关联、进度不解除、restore 和多方向测试 |

## 非目标

- 不根据 activity 猜测“合理静默时间”。
- 不把 idle、settled 或普通进度消息当成回复。
- 不从消息文本前缀推断完成语义。
- 不自动中断、关闭或杀死 Agent。
- 不把 Watchdog 当作业务成功/失败状态。
