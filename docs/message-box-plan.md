# Message Box plan: 接收侧入向消息合批

2026-09-18 用户裁决：合批放在**接收侧最后一公里**（每个接收进程内、真正 `pi.sendMessage` 注入 session 之前），所有发送方保持不变。

前置：[inbound-transport-plan](inbound-transport-plan.md) 先统一入向通道，单一连接给批次顺序兜底。

2026-09-19 复核：`f2bd95b` 把 interrupt 改为只暂停、保留原生队列——原先"interrupt 必须连 box 一起清"的 purge 设计随之失效：box 内消息与原生队列消息现在共享同一存活期语义（interrupt 保留、close/exit 随进程消亡），**不再需要 purge 帧**，方案反而简化。

## 问题

1. **合批是巧合，不是机制。** 通知（receipt / turn-error）每条独立 `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`。真实事故里一次 interrupt 曾产生 4 条通知（2 Agent × turn-error + drop receipt）看似"合并成一批"，实际只是 root 当时正在 turn 中、pi 的 followUp 队列把它们攒到了同一个边界。（该事故的 drop receipt 来自旧 interrupt 语义；`f2bd95b` 后同类突发仍会发生：多子代理集中 turn_error、close 时批量 dropped、多个子代理集中汇报。）
2. **接收方 idle 时突发被切碎。** `triggerTurn: true` + idle → 第 1 条通知立即起一个 turn；第 2~N 条在毫秒级后到达只能排队，进下一个 turn。接收方对部分信息先做出反应，多烧 turn，语义上是"同一事件被拆成多次唤醒"。
3. **跨边界分裂。** 突发正好跨过 turn 结束 → 拆到两次 flush；与队列里其他消息（子代理报告、用户输入）交错时不再相邻。

## 目标语义

- 每个接收进程一个 Message Box：入向消息先进 box，再统一注入 session。
- 一次 flush 的整批**保证进同一个 turn**：idle 接收方只被唤醒一次，忙接收方边界处一起落地。
- 发送方、协议帧、消息格式（customType / deliverAs / details）全部不变；renderer、`agent_read` 类型过滤、状态机 `markMessageDelivery` 不动。
- 入队 = `accepted`（父端 ack 时序不变）；flush 后 `message_end` 才产生 `delivered`。
- box 与原生队列同一存活期：interrupt 时保留（`f2bd95b` 新语义），close/exit 随进程消亡。

## 决策记录

1. **位置**：每个进程一个 box，收拢该进程全部 `pi.sendMessage` 注入口。
   - child：`bridge.onMessage` 的 `inbound_message` / `delivery_receipt` / `turn_error` 三个分支（统一通道后同处一室）；
   - root：`RootRuntime.send`（子→父业务消息）、`deliverOutcomeReceipt`、`deliverTurnError`。
2. **共享模块** `src/core/message-box.ts`，接口 `enqueue({customType, content, display, details, deliverAs})`；root 与 child 共用。
3. **Flush 触发**：
   - 窗口到点（默认 200ms，可参数化）；
   - 装满（默认 8 条）→ 立即 flush（用户指定边界情况）；
   - `steer` 入队 → 立即 flush：steer 语义是"现在进当前 turn"，压它会错过瞄准的边界；立即 flush 顺带把攒着的 followUp 一起带进去；
   - shutdown / close → 丢弃残余（通知本就 best-effort；进程退出后无人读）。
4. **Flush 注入方式**：按序逐条 `pi.sendMessage`，各自保留自己的 `deliverAs`，**只有最后一条带 `triggerTurn: true`**。
   - 忙接收方：全部进 pi 队列，边界处一起落地，与今天一致；
   - idle 接收方：前 N-1 条静默进上下文，最后一条踢起唯一一个 turn。
   - 不合并成一条新 customType：保留 per-message 类型与 details，renderer / 过滤 / 状态机零改动。
5. **interrupt 不需要 purge。** `f2bd95b` 后 interrupt 只暂停当前回合、明确保留原生队列中未读的入站消息；box 是同一条队列向上游的延伸，其中消息同样保留、flush 后进入原生队列并随后被读——这就是新语义的正确行为，不是泄漏。原方案"purge box → clear_queue → abort"整段删除：不加 `inbound_purge` 帧，`abort()` 保持现状（`abort` 单词、独立超时、`ABORT_PENDING` 语义）不动。
6. **read 回执时序不变**：`inbound_result` 在入队时返回 → 父端照旧拿 `accepted`；flush 后 `message_end` 发 `delivered` 帧 → 升级。只多 ≤ 窗口延迟，远小于 5s 确认窗口。
7. **close 路径不改**：进程 shutdown，box 随进程死，未投递消息按 `reader-closed` 走 dropped——语义天然一致。

## 改动点

| 文件 | 变更 |
|---|---|
| `src/core/message-box.ts` | 新增：buffer、窗口计时、容量上限、steer 抢发、flush 注入、shutdown 丢弃 |
| `src/extension.ts` | `RootRuntime` 三处注入口改入 box；`close()` 时丢弃残余 |
| `src/child-extension.ts` | `bridge.onMessage` 三个分支改入 box；`session_shutdown` / `pi_subagent_close` 路径丢弃残余 |
| `src/core/types.ts` | box 窗口/容量常量（如 `MESSAGE_BOX_WINDOW_MS` / `MESSAGE_BOX_CAPACITY`） |
| README / SKILL / design.md | 合批语义与"一批一个 turn"的说明 |

（协议与 `agent-runtime.ts` 无改动：不需要新帧，abort 不动。）

## 已知边界（有意保留）

- 突发跨度超过窗口仍会拆批；窗口 + 容量是延迟与成组之间的取舍，不做无界等待。
- 与用户输入、其他发送方消息的交错不受 box 控制（box 只保证本批相邻、同 turn）。
- **close 竞态**：box 把"accepted 未冲刷"窗口拉长 ≤ 窗口时长；close/exit 时 box 内消息随进程消亡、父端记 `dropped`。若 flush 与消亡贴边，晚到 `delivered` 帧可能落在 `dropped` 之后——沿用既有"后者权威、delivered 最强"规则自愈（design.md 已声明该终态语义），非新增失效模式。
- box 窗口内对 idle 目标的 send 可能瞬时报 `unconfirmed`，窗口内即翻转为 `delivered`；该瞬态与"idle 却未冲刷"的告警语义存在张力，如实测噪音明显再调阈值。
- box 不改变"入队不等于被模型处理"的既有边界；`AGENT_INTERRUPTING` 窗口内的 send 仍在 manager 层被拒，不进 box。

## 验证

```bash
npm run typecheck
npm test
```

确定性 oracle（用 `spawnRpc` 接缝 + 直连 bridge，无需真实模型）：窗口内多条 → 一次 flush、`triggerTurn` 只在最后一条、接收方 idle 只起一个 turn；装满 → 立即 flush；`steer` 入队 → 立即 flush 且保留 `deliverAs`；interrupt 期间 box 内消息**保留**并在随后 `delivered`（对齐 `f2bd95b` 语义）；`close` → 残余丢弃、父端记 `dropped`。真实 R→A→C 沿用 [roadmap](roadmap.md) 既有模式。
