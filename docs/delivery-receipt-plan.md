# Delivery receipt plan: send-success 与 read-confirmation 分离

设计决策：取消"30s 未确认即 UNKNOWN"的竞速误报；发送成功与读取确认分层；读取确认以后补系统消息通知发送方。

> 已被 [`delivery-outcome-plan.md`](./delivery-outcome-plan.md) 取代：回执从 read receipt 泛化为 delivery receipt，并补齐 `dropped` 终态与同步 5s 语义。本文保留为该次改动的历史记录。

## 问题与证据

示例：接收方正忙时，消息在回执窗口结束后才被读取。

- child 在第 0 秒调用 `agent_send`，此时 root 正忙于自己的 turn，`followUp` 语义要求等接收方 turn 结束 → 注入排队。
- `RootRuntime.send`（`src/extension.ts`）的固定 30s 回执竞速在第 30 秒超时，回执被标为 `PI_SUBAGENT_ROOT_DELIVERY_UNKNOWN`。
- 消息本身没有丢失：第 90 秒 root turn 结束后 `custom_message` 正常落盘，但 root 端没有任何主动唤醒，消息直到用户下一次交互才可见。
- 结论：竞速从"提交时刻"起算，而投递合法地可能晚于 30s；投递成功被误报为 unknown，且 late `recordDelivery` 无法修复已定稿的回执。

## 目标语义

1. **5s 快路径**：`runtime.send` 注入/入队成功后最多等待 `READ_CONFIRM_TIMEOUT_MS`（5s）；窗口内读取确认到达 → 直接返回“已完成”（`delivered`，无回执消息）；超时 → 返回“已发送、未读”（状态保持 `accepted`），不再产生任何超时错误。
2. **两态区分**：`accepted` = 已发送、未读确认；`delivered` = 接收方会话已落盘该消息（读取确认）。
3. **通用补发回执（any→any）**：读取确认统一由 manager 在 `delivered` 事件里路由到 sender 的 runtime，向 sender 自己的会话注入一条 display-only 系统消息（`triggerTurn: false`，不产生模型回合）。回执只带标识不带正文：`messageId + 发送方 → 读取方 + observedAt`。sender 是 root → `RootRuntime.deliverReadReceipt` 经 `pi.sendMessage` 注入 root 会话；sender 是 child → `NativeProcessRuntime.deliverReadReceipt` 经 bridge `read_receipt` 消息发给该 child，child-extension 在自己会话注入；child→grandchild（中间 child 发起）同样覆盖。
   - 快路径消费掉的确认不发事件，因此不补回执；fast-path 的意义正是省掉这条消息。
4. 硬失败语义不变：目标关闭/拒绝/bridge 断开/入队抛错 → `failed`；进程重启时在途 `accepted` → `unknown`（fail-closed，既有 restore 行为保留）。

## 改动点

| 文件 | 变更 |
|---|---|
| `src/core/types.ts` | `AgentRuntime.send` 返回类型增加 `readConfirmed?: boolean`；新增 `READ_CONFIRM_TIMEOUT_MS` 与可选 `deliverReadReceipt` |
| `src/extension.ts` | `RootRuntime`：删除 30s race，改为 5s 快路径（窗口内确认→直接完成；超时→queued-unread）；`recordDelivery` 消费等待者或 emit 事件；实现 `deliverReadReceipt` |
| `src/rpc/agent-runtime.ts` | `NativeProcessRuntime.send` 同样 5s 快路径；bridge delivered ack 消费等待者或 emit 事件；`deliverReadReceipt` 经 `bridge.sendToAgent` 发送 |
| `src/core/manager.ts` | `deliver()`：窗口内确认 → `delivered`；超时未读 → 保持 `accepted`；rejected → `failed`；其余 → `unknown`。`handleRuntimeEvent` 在读取升级时向 sender runtime 路由一次回执 |
| `src/bridge/protocol.ts` | 新增 `read_receipt`（messageId + toAgentId + readByAgentId + observedAt，不含正文）与校验 |
| `src/bridge/server.ts` | 新增 `sendToAgent` 定向发送 |
| `src/child-extension.ts` | bridge `read_receipt` → 向自己会话注入 display-only 回执（含 from→readBy 标识） |
| `src/ui/agent-renderers.ts` | 注册 `pi-subagent-read-receipt` 渲染器：dim 卡片 + 分隔线，expanded 展示详情 |
| `test/core.test.ts` | accepted→事件确认→delivered、delivered 不降级、回执恰好一次路由 |
| `test/root-send-receipt.test.ts` | RootRuntime 快路径/超时路径/晚到确认事件 |

## 非目标

- 不改 child-side `agent_send` 的 30s `message_result` 竞速：bridge 存活时 parent 的 `accept` 立即返回，该超时只剩真实传输故障含义。
- 不改 restore 的 accepted→unknown 翻转与 close/interrupt 生命周期。
- read receipt 使用 `triggerTurn: false`：唤醒责任仍在消息本体（`[From Agent ...]`），回执是簿记不是唤醒；若未来需要"读后唤醒"另行决策。

## 验证

```bash
npm run typecheck
npm test
```

确定性 oracle：窗口内确认→直接 delivered 无回执；窗口外确认→accepted 保持、事件到达翻转 delivered、delivered 不被降级；回执只路由给 sender 且恰好一次；入队失败仍是 failed/unknown。真实 R→A 链路的 actual 验证按 roadmap 属后续步骤，不在本计划宣称。
