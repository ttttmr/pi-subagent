# Delivery outcome plan: accepted 之外的终态与结局回执

2026-09-17 用户裁决（承接 `docs/delivery-receipt-plan.md`）：把 5s 快路径接入同步语义，并补齐"确定不会被读"的终态。

## 问题

`89539b4` 已修掉"30s 竞速误报"：接收方忙时消息合法地晚于窗口，不再标 `UNKNOWN`。剩下四个洞：

1. `accepted` 同时表示"排队待读"和"已被销毁（abort/close/exit）"，发送方无法区分。
2. 生产上 `agent_send` / bridge 发消息都走 `manager.accept()`（fire-and-forget），同步返回永远是 `accepted`；5s 快路径只在后台跑。
3. `failed`（accept 之后的传输失败）没有回执，发送方收不到。
4. UI/文档残留旧语义：`agent-messages.ts` 写 "not a read receipt"，README/SKILL 写 "interrupted → unknown"。

## 目标语义

| status | 含义 | 终态 |
|---|---|---|
| `accepted` | 已入队，等待接收方会话 flush | 否（唯一非终态） |
| `delivered` | 接收方会话已 flush（read-confirmed） | 是，最强 |
| `dropped` | 接收方在读到之前结束（interrupt/close/exit/spawn_failed） | 是 |
| `failed` | 主动拒绝、bridge 断开、入队抛错 | 是 |
| `unknown` | 仅重启恢复 / 无法判定 | 否，晚读可升级 |

同步语义：`agent_send` await `manager.send()`，最多等 `READ_CONFIRM_TIMEOUT_MS`（5s）；窗口内读到 → 直接返回 `delivered`（不发回执，减少消息）；超窗 → 返回 `accepted`。

结局回执：同步返回之外的终态，用一条会**唤醒发送方**的系统消息补齐（`triggerTurn: true` + `deliverAs: "followUp"`），只带标识不带正文：`messageId + 发送方 → 接收方 + outcome + observedAt(+error)`。

## 决策记录

1. 同步返回接 5s 快路径：窗口内确认即合并返回 `delivered`，否则 `accepted`。
2. `MessageStatus` 新增终态 `dropped`（用户选 A）。
3. 回执从 read receipt 泛化为 delivery receipt，覆盖 `delivered` / `dropped`。
4. 回执必须唤醒发送方（`triggerTurn: true`）。
5. 命名统一：`delivery_receipt` / `deliverOutcomeReceipt` / customType `pi-subagent-delivery-receipt`。
6. 删除 `accept()`：同步 `send()` 已把硬失败 `failed` 内联返回，回执不再需要 `failed` outcome；`accept()` 因此成为本次变更造成的死代码，一并移除。

## 改动点

| 文件 | 变更 |
|---|---|
| `src/core/types.ts` | `MessageStatus` 增 `dropped`；`OutcomeReceipt`；`deliverReadReceipt` → `deliverOutcomeReceipt` |
| `src/core/state.ts` | 解码白名单增 `dropped`；`markMessageDelivery` 让 `dropped`/`failed` 只被 `delivered` 覆盖 |
| `src/core/manager.ts` | 删除 `accept()`；`notifyOutcome` 统一路由 `delivered`/`dropped`；`dropUndeliveredInbound` 在 interrupt/close/stop/exit/spawn_failed 标记并通知 |
| `src/extension.ts` | 三处发消息改 `await send()`；`RootRuntime.deliverOutcomeReceipt` |
| `src/child-extension.ts` | 处理 `delivery_receipt`，唤醒自身会话；注册共用消息渲染器；工具卡片使用 self-only identity（peer 回退 ID） |
| `src/bridge/protocol.ts` | `read_receipt` → `delivery_receipt`；`outcome` 从 obsolete 字段移除；`message_result` 状态放宽到 `MessageStatus` |
| `src/rpc/agent-runtime.ts` | `deliverOutcomeReceipt` 经 `bridge.sendToAgent` 定向发送；新增 `spawnRpc` 测试接缝（默认 `RpcClient.spawn`） |
| `src/core/receipt.ts` | 新增：回执文案与 customType 单点 |
| `src/ui/*` | renderer 改名；`dropped` 配色/文案；回执卡片复用来信卡片框架（`Box(1,1,customMessageBg)` + `agentMessageLines`）；`registerCoordinationMessageRenderers` 由 root 与 child 共用 |
| README / README.zh-CN / SKILL / design | 五态、同步语义、删旧说法 |

## 已知边界（有意保留）

- root 作为接收方被原生 Esc 清队列：manager 观测不到该信号，消息停在 `accepted` 直到重启转 `unknown`。child 作为接收方的 manager 驱动 interrupt/close/exit 全部覆盖。
- 极罕见先发 `dropped` 回执、随后晚到 `delivered` 再发一条 read 回执（后者权威）。不做去重集合，保持简单。

## 验证

```bash
npm run typecheck
npm test
```

确定性 oracle：窗口内确认 → `delivered` 且无回执；超窗 → `accepted`；interrupt/close/exit → `dropped` + 回执一次；drop 后晚读 → 升级 `delivered` 并再发一次 read 回执；`delivered` 不可降级；`delivery_receipt` 协议校验与定向投递；root 回执 `triggerTurn: true`。`test/native-fast-path.test.ts` 用 `spawnRpc` 接缝 + 直连 bridge ack 确定性地覆盖 `NativeProcessRuntime` 的快路径/超窗/断开三态，无需真实模型。
