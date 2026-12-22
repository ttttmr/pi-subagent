# Turn error plan: 子级静默死亡时唤醒父级

子 Agent 的回合因模型或服务商错误结束时，应主动唤醒父 Agent。例如，请求以 `stopReason: 'error', errorMessage: 'fetch failed'` 终止，子 Agent 进入 `open + idle`。如果父 Agent 误以为任务仍在进行，双方就会一直等待。

## 问题

1. pi 的 RPC `agent_settled` 事件不带 stopReason，父侧 manager 只能把错误回合记成普通 `idle`。
2. 协调是消息驱动的：子级只有收到消息才醒，父级只有收到 `agent_message` 才被通知。基础设施级错误发生时模型没机会执行"向父汇报"，两边永远等下去。
3. `open + idle` 在"还在干活 / 干完了忘汇报 / 已经死了"三种状态间不可区分。

## 目标语义

- 检测点在 `agent_end`（pi RPC 原样转发，含完整 `messages`，最后一条 assistant 带 `stopReason`/`errorMessage`）+ `agent_settled`（auto-retry 耗尽后才触发）：settled 时缓冲仍是 `error` 才算终态，瞬时错误被后续成功 run 覆盖，不误报。
- 只报 `stopReason: 'error'`；`aborted` 由父级发起，父级已知。
- 每个出错回合恰好一条通知；发送后清缓冲。
- 通知走 delivery receipt 的同款通道进**父级自己的会话**（`triggerTurn: true` 唤醒）：root 子级由 `RootRuntime` 直注；child→grandchild 经 bridge `turn_error` 帧由父级 child-extension 注入。
- 子级 state 记录 `lastTurnError`（decode 校验 + restore 保留），`agent_status` / agent-viewer 直接可见，事后排查不必翻 transcript。

## 改动

| 文件 | 内容 |
|---|---|
| `src/core/types.ts` | `turn_error` lifecycle 事件、`TurnErrorReceipt`、可选 `deliverTurnError`、`AgentRecord.lastTurnError` |
| `src/rpc/agent-runtime.ts` | `agent_end` 缓存最后 assistant 的错误；`agent_settled` 时发 `turn_error`；`deliverTurnError` 经 bridge 定向投递 |
| `src/core/state.ts` | `markTurnError`；`decodeAgentRecord` 校验并保留 `lastTurnError` |
| `src/core/manager.ts` | 处理 `turn_error`：记 state + `notifyTurnError`（best-effort，同 receipt） |
| `src/core/receipt.ts` | `TURN_ERROR_TYPE` customType 与 `turnErrorMessage` 文案单点 |
| `src/bridge/protocol.ts` | `turn_error` 帧类型与校验 |
| `src/extension.ts` / `src/child-extension.ts` | 注入 `pi-subagent-turn-error` 唤醒消息 |
| `src/ui/agent-renderers.ts` | turn-error 卡片（复用来信卡片框架，`status: failed`） |
| `src/ui/agent-viewer.ts` | 详情页显示 `Last turn error` |
| `skills/agent-coordination/SKILL.md`、README.md、README-zh-CN.md | 语义说明与建议动作 |

## 确定性 oracle

- settled 时缓冲为 error → `turn_error` 一次 + `lastTurnError` 落 state + 父 runtime 收到 receipt；
- 非错误 settled → 无 turn_error 且缓冲清空；
- error run 之后同轮成功 run（auto-retry）→ 不报；
- 孙级错误 → 通知直接父级而非 root；
- `turn_error` 帧校验拒绝缺字段/空 error/携带 obsolete `outcome`；
- root 注入 `triggerTurn: true`、`display: true`；
- restore 后 `lastTurnError` 保留。`test/turn-error.test.ts` 用 `spawnRpc` 接缝推事件，无需真实模型。

## 后续

`agent_read` / `agent_list` 的分页协议经用户裁决重构：排序与翻页为独立选项——`order` 排序（read 按时间戳合并时间线、list 按创建时间；默认 `newest`，页 1 从最新开始；`oldest` 为时间正序），`page` 在该序列上顺序翻页。去掉了向量 cursor 与临时的 `tail` 参数；每次读取都是新鲜快照，新追加条目（含投递状态更新）移入页 1；TUI 历史页同步改为页码翻页。
