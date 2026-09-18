# Inbound transport plan: 父→子投递统一到 bridge，移除命令式 IPC

2026-09-18 用户裁决：先统一入向投递通道，再在其上做 Message Box；不再复制命令式 IPC（不新增 `pi_subagent_purge`）。

2026-09-19 复核：`f2bd95b` 已把 interrupt 改为只暂停不丢弃（`abort` 不再发 `clear_queue`），本文档按新语义更新——命令式 IPC 仍只剩 `pi_subagent_receive` 与 `pi_subagent_close` 两处，RPC 原生控制面进一步收窄。

## 问题

1. **同一件事两条通道。** 业务消息走 stdin RPC：`NativeProcessRuntime.send` → `{"type":"prompt","message":"/pi_subagent_receive <base64>"}` → 子端命令 handler 解码校验 → `pi.sendMessage`。通知（`delivery_receipt` / `turn_error`）走 socket：`bridge.sendToAgent` → 子端 `onMessage` → `pi.sendMessage`。两条通道认证方式、ack 机制、失败映射各不相同。
2. **命令即 IPC 的代价。** `pi.sendMessage` 是进程内 API，RPC 没有对应动词；`steer`/`follow_up` 明确拒绝扩展命令（pi rpc.md），唯一能立即触达扩展代码又不污染上下文的缝就是 `prompt` + 扩展命令。代价是：占用用户命令命名空间、信封退化成 base64（slash command 参数是单个裸字符串）、入向注入能力被表达成"命令"。`/pi_subagent_close` 同款（`src/rpc/client.ts` 的 `close()`）。任何新的父→子注入需求（例如 Message Box 的 purge）都会再复制一份命令。
3. **两条通道之间无序。** 业务消息走 stdin、通知走 socket，同一对 Agent 的入向消息相对顺序没有保证；对要做批次顺序的接收侧合批，这是前提缺口。（`f2bd95b` 后 interrupt 本身不再跨通道发 `clear_queue`，但双通道并存的顺序与维护缺口不变。）

## 目标语义

- **RPC 只做原生控制面**：`abort` / `get_state` 等 pi 原生动词，不由扩展命令承载业务。`clear_queue` 自 `f2bd95b` 起已无调用方；`prompt` 目前仅剩 `/pi_subagent_close` 一处用途（决策 3 落地后归零），届时 stdin 上不再有任何扩展自定义命令。
- **bridge 做数据面**：父→子的一切会话注入（业务消息、通知、purge）都走已认证的 per-agent socket 连接，与子→父方向对称。
- 删除 `pi_subagent_receive`；`pi_subagent_close` 见决策 3。
- 保留现有两阶段语义：入队 = `accepted`（新 ack 帧），落进 session = `delivered`（`message_end` → `delivered` 帧），硬拒绝 = `failed` 内联，超时 = `unknown`。
- 单通道之后，同一连接的入向顺序成为确定事实——这是 Message Box 批次顺序的前提。

## 决策记录

1. 新增父→子帧 `inbound_message`（messageId / fromAgentId / toAgentId / text / delivery）与 `inbound_result`（messageId / accepted / error）作为 ack。**不复用现有 `message` 帧**：`message` 已表示子→父业务消息，方向靠连接区分会让校验和阅读都产生歧义。
2. 子端校验全部保留：`isBridgeMessage` 形状、`toAgentId === agentId`、文本上限（bridge 校验已含 65,536 字节，不再需要 base64 与 100,000 字符的编码侧 guard）。校验失败回 `inbound_result{accepted:false, error}`，父端映射为 `target rejected: <error>` → `failed`。
3. **`pi_subagent_close` 一并迁移（推荐）**：新增父→子 `close_request`，子端 handler 与现命令 handler 同逻辑（停 watchdog、发 `close` 帧、关 bridge、`ctx.shutdown()`）；`RpcClient.close` 保留 stdin EOF 与退出等待作为兜底。若不迁移，需在本文档记明保留理由。
4. 超时语义不变：`inbound_result` 超时不是拒收，按现有 `manager.deliver` 映射为 `unknown`，仍可被晚到 `delivered` 升级。
5. 不引入 `pi_subagent_purge` 命令；`f2bd95b` 后 interrupt 保留排队消息，Message Box 也不再需要 purge（见 [message-box-plan](message-box-plan.md) 决策 5）。
6. `abort` / `get_state` 等保持 RPC 原生动词，不迁到 bridge：它们是 pi 的进程内控制语义，不是扩展投递。`abort` 现带独立的 `ABORT_TIMEOUT_MS`（120s）预算与 `PI_SUBAGENT_ABORT_PENDING` 超时语义，迁移不改这一点；顺带收益是业务投递不再与 stdin 上一个可能长阻塞的 abort 共享命令通道。

## 改动点

| 文件 | 变更 |
|---|---|
| `src/bridge/protocol.ts` | 新增 `inbound_message` / `inbound_result` / `close_request` 帧与严格校验 |
| `src/rpc/agent-runtime.ts` | `send()` 改走 `bridge.sendToAgent` + `inbound_result` 等待；断开预检 `isAgentConnected` 不变 |
| `src/child-extension.ts` | 删除 `pi_subagent_receive`（决策 3 时一并删 `pi_subagent_close`）；解码/校验/注入收进 `bridge.onMessage`，与通知共用同一入口 |
| `src/rpc/client.ts` | `close()` 改发 `close_request`（决策 3） |
| `test/native-fast-path.test.ts` | 投递 ack 从 FakeRpc（`request(command, timeoutMs?)`）的 prompt 响应改为 peer 发 `inbound_result`；窗口/超窗/断开三态 oracle 不变 |
| `docs/validation/profiles.md` | 机制描述从"命令 → sendMessage"改为"bridge 帧 → sendMessage"（`before_agent_start` 结论不变） |
| README / SKILL / design.md | 实现时同步投递通道描述（RPC 控制面 / bridge 数据面） |

## 已知边界（有意保留）

- bridge 断开时业务消息不可投递：与现状一致（`send` 已前置 `isAgentConnected`，命令路径同样要求 bridge 在线）。
- 迁移 close 后优雅关闭依赖 bridge；bridge 半死时退回 stdin EOF。今天是"命令优雅路径与 bridge 相互独立"，这一点会被放弃——但子端 `bridge.onDisconnect` 的 parentLost 自毁与 EOF 兜底仍在。
- 单通道不改变"只保证入队、不保证模型业务成功"的既有边界。

## 验证

```bash
npm run typecheck
npm test
```

确定性 oracle：`inbound_message` 形状校验（缺字段/空 text/错 `toAgentId` 拒绝并回 `inbound_result{accepted:false}`）；窗口内读确认 → `delivered` 内联、超窗 → `accepted` 后由 `delivered` 帧升级、拒收 → `failed` 内联、ack 超时 → `unknown`；bridge 断开 → `PI_SUBAGENT_CHILD_DISCONNECTED` 内联；同连接入向顺序 = 发送顺序。`readState` 不经 `inbound_result` 透传：它由发送侧 `manager.deliver` 随 `SendResult` 直接返回调用方（`message_result` 已带 `readState` 是子→父方向的先例）。`validate:interrupt-runtime` 走扩展自身 `runtime.send`，迁移后自动覆盖新投递路径。真实 R→A→C 回归沿用 [roadmap](roadmap.md) 既有模式，不新增 oracle。
