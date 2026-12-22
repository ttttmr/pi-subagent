# Agent-only 设计

状态：Agent-only 基线、`agent_config`、runtime fault 通知与消息回复 Watchdog 已实现；验收结果与保留缺口见[新版验证记录](validation/agent-only.md)。公共接口以 [README](../README.md#ten-tools) 和[Agent 配置计划](agent-config-plan.md)为准。

## 架构和原生事实

一个 root Pi extension 中的 `AgentManager` 管理整棵逻辑树。每个 child 是独立 `pi --mode rpc` 与原生 session，嵌套请求仍回到同一个 root core，不复制 manager。

- `core/state.ts`：Agent/Message projection、树权限、恢复校验、列表与状态。
- `core/manager.ts`：异步投递、逐层唤醒、代次隔离、interrupt/close/resume/退出清理。
- `native/state-store.ts`：仅经 `pi.appendEntry` 写注册表、完整 `getEntries` 恢复；不使用 active branch 回滚外部事实。
- `native/agent-history.ts`：root 注册表 + child 原生物理历史的有界投影。
- `rpc/client.ts`：Pi RPC 客户端。子 Agent 的 stdio 是 bridge 目录下的两个 FIFO（`<connectionId>.rpc-in/.rpc-out`），子进程同时持有两端，所以 stdin 不会 EOF、无人读时 stdout 只阻塞；`detach()` 释放本代的读写端并返回纯数据交接记录，`RpcClient.attach()` 按路径重新接入（为 reload 交接准备，见 [reload 计划](reload-plan.md)）。退出码只有启动它的那一代能拿到；接入的一代靠 signal-0 轮询加启动身份发现退出。测试与脚本驱动根进程时仍用匿名管道。
- `rpc/agent-runtime.ts`：RPC 进程拥有者、实际 model/name 验证、open Agent 的 model/thinking 配置回读、队列控制、事件观察与退出确认。thinking 按 Pi 模型能力规范化，实际值回写注册表。stdin RPC 承载 Pi 原生控制动词（`get_state`/`set_model`/`set_thinking_level`/`abort`）。
- `bridge/`、`child-extension.ts`：每树一个 UDS，单 Agent/代次认证，AbortSignal 感知请求；直接父身份 watchdog 只关闭自己。父→子的会话投递（`inbound_message`、通知、`close_request`）全部走这条数据面，不再使用扩展命令。
- `tool-contract.ts`、`skills/agent-coordination/`：共享十工具合同与轻量工作流说明；root 另有 `agent_peers`（child 不注册）。
- `peer/`：同机 root 互通。复用每个 root 的 bridge socket，按**第一帧**分流：`hello` 走 child 认证，`peer_*` 走无 Agent 身份的单请求连接；发现靠扫目录加 `peer_info` 探测；两端镜像记录、自动已读回执、回复即已读兜底、仅发送方计时。设计与评审结论见 [peer-plan](peer-plan.md)。

root 原生 custom entries 是注册表唯一事实来源，child 原生 session 是其对话来源。child session 由 Pi 原生 `SessionManager` 分配 id 与文件名（`<timestamp>_<sessionId>.jsonl`），与 root 同目录；child `agentId` 就是它的 Pi session id，header 的 `parentSession` 指向直接父 Agent 的 session 文件，因此 `/resume` 里子会话缩进挂在父会话下。启动时注入的 `<child>.system.md` 与子进程 stderr 日志 `<child>.stderr.log` 与之同级；owner 标记在 root session 文件旁。owner 标记只做独占，不是第二份注册表。root 首个真实 assistant 前不能确认原生持久化前提时，拒绝产生外部副作用；不伪造 session 刷盘。子会话可被 `pi -c`/`/resume` 直接打开：入口通过子会话显式标记（新建子会话写入 `pi-subagent.child.v1`、fork 子会话复用 `pi-subagent-fork`，且均绑定自身 `agentId`）以及对旧子会话的兼容检查（伴随 `<child>.system.md` 或沿 `parentSession` 回溯祖先注册表）识别子会话并拒绝接管（`PI_SUBAGENT_CHILD_SESSION_OPENED`），避免与真 root 同时写同一文件；若子会话文件被删除后由裸 append 重建（无 header），启动以 `PI_SUBAGENT_CHILD_SESSION_INVALID` 拒绝复用。这个 id 对齐只作用于新会话：改动前写入的 child 记录仍指向旧 `pi-subagent/<parentAgentId>-<uuid>.jsonl`，其 header id 是当时 Pi 自己的 session id，与 `agentId` 不等；`childSessionFile` 路径始终是权威，恢复只校验首行是合法 header，不因 id 不同而拒绝。普通原生 `/fork`、`forkFrom` 或 worktree 迁移若仅携带 `parentSession` 且不含其他 root 的 `pi-subagent.state.v1` 注册表，则正常作为新根会话启动；若已拷贝原 root 注册表（`recordedRoot !== sessionId`），则仍按历史只读 fork 处理（`PI_SUBAGENT_FORK_READ_ONLY`）。

## 交互与消息流

### 拓扑：每 child 两条通道

```text
┌──────────────────────── root Pi 进程 ────────────────────────┐
│ AgentManager + StateCore（注册表唯一事实，native entries）     │
│ MessageDeadlineWatchdog（按要求回复的 messageId 计时）        │
│ RootRuntime：root 自己的会话（MessageBox → pi.sendMessage）   │
│ BridgeServer：每树一个 UDS（tmp/pi-subagent/<rootSid>.sock）  │
└───────┬───────────────────────────────────────┬─────────────┘
        │ FIFO stdio JSONL RPC（控制面）         │ UDS bridge（数据面，hello 认证）
        │ 下发：get_state / set_model /          │ 父→子：inbound_message、close_request、
        │   set_thinking_level / abort；         │   delivery_receipt、turn_error、
        │ 兜底：校验身份后 SIGTERM               │   runtime_fault、watchdog_alert
        │ 事件：agent_start、tool_*、            │ 子→父：message、child_create、child_action、
        │   compaction/retry、agent_end、        │   inbound_result（入队 ack）、
        │   agent_settled、rpc_*                 │   delivered（已读确认）、close
┌───────┴───────────────────────────────────────┴─────────────┐
│ child = 独立 `pi --mode rpc` 进程                              │
│ child-extension：BridgeClient + MessageBox + ParentWatchdog    │
└──────────────────────────────────────────────────────────────┘
```

所有 child 的 `agent_*` 工具调用都经 bridge 回到同一个 root AgentManager；嵌套 send 不复制 manager，只在 root 汇聚后再按目标分发。

### send 时序（任意方向）

```text
agent_send ─► manager.send
  │ ① acceptMessage：持久化 status=accepted + expectsReply；要求回复时 replyWithinMs 缺省 20min
  │ ② deadlines.arm(message)（仅 expectsReply=true；按 messageId 独立计时）
  │ ③ deliver → wakeChain（懒唤醒 stopped 祖先与目标）→ NativeProcessRuntime.send
  │       │── inbound_message ─────────────► child extension
  │       │                                    │ MessageBox.enqueue ◄─ 接受点
  │       │◄── inbound_result(accepted) ──────┤（ack 只证明进了入站管道）
  │       │                                    │ flush：200ms 窗口 / 满 8 条 /
  │       │                                    │   steer 独立立即；每批一次 triggerTurn
  │       │                                    │ message_end 钩子（注入进会话=已读）
  │       │◄── delivered ─────────────────────┤
  │       ▼ 等读确认 ≤5s（READ_CONFIRM_TIMEOUT）
  └─ 返回：delivered(read) │ accepted(queued/unconfirmed) │ failed │ unknown
          failed/dropped → deadlines.disarm
```

send 已按 queued 返回后，`delivered` 帧走生命周期事件通道：`markDelivered`（写 readAt）+ 给发送方推一次 `delivery_receipt` 唤醒；完成判据是回信，readAt 只是回信解除的前提。目标为 root 时走同一条 `manager.send`，只是 `RootRuntime.send` 的末公里是 root 自己的 MessageBox。注入给模型的 `pi-subagent-message.content` 同时包含可见的 `messageId`、`createdAt`、`expectsReply`、`replyWithinMs` 和 `replyToMessageId`；`details` 仅保留扩展元数据与投递确认用途，不能作为模型读取协议。

### 回流通知：统一经接收方 MessageBox 唤醒会话

```text
事件源                          manager               接收方会话注入
────────────────────────────────────────────────────────────────────
queued 消息后被读 / 未读被丢弃  → notifyOutcome      → delivery_receipt
settled 回合带 model/provider 错 → notifyTurnError    → turn_error（直接父）
RPC/bridge/control 确定性故障   → notifyRuntimeFault → runtime_fault（直接父）
replyWithinMs 到期未收到关联回复 → notifyWatchdogAlert→ watchdog_alert（消息发送方）
                                  → 自动复制并推进同一 messageId Watchdog
普通来信                        → 目标 runtime.send  → pi-subagent-message（root display:true / child false）
                                   │
                                   ▼
   RootRuntime.box.enqueue ／ bridge 帧 → child box.enqueue
   → 空闲：pi.sendMessage（display:true，同模式批次 envelope，triggerTurn:true）
   → 忙碌：box 保管；安全边界以 triggerTurn:false 追加当前上下文并请求继续
```

通知与来信共用 MessageBox 合批窗口，相同 delivery 的突发包装为一条原生消息；回执是尽力送达的簿记，不改变投递状态机。

### replyWithinMs 计时器生命周期

```text
arm（send 时；仅 expectsReply=true，按 messageId 独立）
  │ replyDueAt = createdAt + replyWithinMs（含排队）
  │ 完成判据 = 另一条消息显式携带 replyToMessageId；settle 或进度报告不算
  ├─取消·回复：replyToMessageId 指向本请求，且 request.readAt ≤ 回复 createdAt
  ├─取消·终态：failed / dropped（发送被拒、接收方退出丢未读入站）
  ├─取消·干预：interrupt 成功解除调用方名下 bound；
  │             读后 turn_error 解除直接父级名下 bound（父级已被唤醒）
  ├─取消·关闭：agent_close 成功解除调用方名下、目标子树内已读取消息的 bound，持久化 completionCancelledAt
  ├─取消·清理：dispose；restore 按 messageId 恢复所有 Watchdog，未到期按剩余时间重排，已到期补发并自动延期
  └─到期 → 守卫：done | cancelled | failed | dropped 静默跳过；
           发送方无 live runtime → 不写 replyAlertedAt，留待 restore 重试
           └► watchdog_alert 给发送方（附 unread / read-no-reply 证据与当前 activity/state）
              → 持久化 replyAlertedAt/replyAlertCount，replyDueAt 自动推进一个 replyWithinMs 周期
              → 告警不改 status/activity/state，不 interrupt，不杀进程
              → 后续关联回复仍补记 doneAt（alerted, replied later）
```

### 关闭与父死

```text
close：manager 标整树 closing → runtime.close
  → bridge close_request → child：停 ParentWatchdog、dispose box、
    回 close 帧、ctx.shutdown → rpc_exit 确认 → closed
  wedged 时校验进程身份后 SIGTERM 兜底（FIFO 无法产生 stdin EOF）；退出无法证明 → unknown

父死：child 的 ParentWatchdog 每 100ms 校验 parentPid 启动身份，或 bridge 断开
  （stdin 是 FIFO，父死不会让子进程收到 EOF；这两条路径是唯一的父死检测）
  → parentLost：在飞请求全部失败返回、ctx.abort + shutdown、1s force-exit 兜底
  只结束自己进程；root 侧收到 exit 事件后 stopDescendants 级联停止其后代
```

## 身份和上下文

运行时追加身份：root 会话用每回合 `before_agent_start`；child 的 own/parent ID 与一条引导读取 bundled `agent-coordination` Skill 的简短提示先由 runtime 写入文件，随后追加可选的 profile 名称与 prompt，再通过 `--append-system-prompt <file>` 注入基础系统提示（消息触发的回合不会触发 `before_agent_start`，不能用逐回合钩子）。每次有 profile 时追加第三行 `Agent Profile: <name>`。原生 session 名固定为 `subagent: <name>`（注册表仍保存纯 name），恢复仍保留。来信正文固定 `[From Agent <sender-id>]\n<text>`；发送者取认证连接，不信任模型。

可选的 agent profile 从 Pi 自己的资源目录读取：项目 `CONFIG_DIR_NAME/agents/**/*.md`（当前 `.pi/agents`）与从 cwd 到 git root 的 `.agents/agents/**/*.md`，用户 `getAgentDir()/agents/**/*.md`（跟随 `PI_CODING_AGENT_DIR`）与 `~/.agents/agents/**/*.md`；格式为标准 agent markdown，只适配 name（仅作选择键）/model/thinking/prompt：model 仅接受 `provider/id`，thinking 仅接受 Pi 支持的级别，prompt 追加在固定身份与 Skill 引导之后且上限 32 KiB，其余字段忽略。Agent 的 name 始终由调用参数给出，一个 profile 可创建多个 Agent；显式 model/thinking 覆盖 profile，初始 message 作为用户消息追加、不覆盖 profile 提示。解析结果（profile name 与 prompt）在创建时写入 `AgentRecord.profile` 快照，resume 只读快照、不重读文件；profile 是可观察配置，不是工具/文件系统权限边界，也不引入角色状态机。`agent_profiles` 只读列举 profile 元信息，传 `name` 返回该 profile 当前文件定义（含 prompt 与 path）；两个读取口径不同——`agent_profiles` 读磁盘现状，`agent_status` 默认只给 profile 名，`detail` 才返回 record 中冻结的创建时快照。

子进程是与父同权的完整 Pi 会话：按正常发现与项目信任规则加载全部扩展/skills/context files，再显式叠加受控 child 扩展和 bundled Skill；本包 root 入口检测到子进程环境变量后不初始化。父对话不复制。允许宿主工具不等于安全沙箱；鉴权仍由原生 Pi 负责，不把凭证写入注册表或查询。

## 状态与投递

Agent `state`：starting/open/closing/stopped/closed/unknown。
`activity`：idle/generating/tool/compacting/retrying/unknown。
Message `status`：accepted/delivered/dropped/failed/unknown。

创建记录先写入，再启动并验证实际 model/name；Pi clamp 后的实际 thinking 会回写记录。无初始 message 不触发模型；有初始消息按普通 send 投递。`agent_config` 只允许严格祖先修改后代：open 通过 RPC 回读，stopped 只更新注册表，均不启动模型回合。

接收方最后一公里按会话合批（`core/message-box.ts`），root 与 child 共用 `core/message-box-lifecycle.ts`：缓存窗口从第一条起算（非 debounce，延迟有界），满容量立即尝试 flush。同一 delivery 的多条消息包装成一个 `pi-subagent-message-batch`，单条保留原格式。批次正文保留每条消息的发送者、ID、回复关联与原文，details 保存独立 payload。空闲时用 `triggerTurn:true` 唤醒一次；忙碌时由 box 保管，不进入 Escape 会清空的原生 steer/followUp 队列。steer 在 `turn_end` 安全边界追加，followUp 等 `agent_before_settle` 的自然结束边界；错误回合的原生循环会忽略 `turn_end` 的继续请求，因此该分支保留 steer，等重试/压缩处理结束后交给 `agent_before_settle` 投递。追加均为 `triggerTurn:false`，边界返回 `continue:true`。Pi 把待追加上下文放在工具结果之后、下一次模型请求之前，避免拆开 tool call/result。

每个 envelope 有独立 UUID；消费通过原生扩展 `message_end` 或活动分支的 custom_message 提交记录确认，且只确认本 box 跟踪的 envelope。后者弥补上下文追加不发扩展 `message_end` 的差异；确认表示进入会话上下文，不保证模型已采取行动。注册表、Watchdog 与回复关联仍以原 message ID 为单位；UI 分别渲染原卡片，历史读取不重复注册表来信。注入失败不确认、不自动重试可能已消费的批次；后续真实运行先核对活动分支，再恢复未提交 handoff。关闭或 reload dispose 后残余与后续到达一并丢弃，旧遗留注册表记录不自动重发。

Escape 或 interrupt 中断时暂停旧缓存和计时器，不自动启动下一回合；工具取消还检查 `ctx.signal.aborted`，因为原生 `turn_end.outcome` 可能仍为 completed。下一次显式运行或新来信恢复投递，保留的 steer 在恢复运行的首次响应前追加，followUp 仍等自然结束。边界已提交的消息保持已消费语义，不撤回历史。

公开 API 仍有两个空闲通知缺口：手动压缩成功后无 `agent_settled`，压缩期间到达的来信可能等到下一次输入才处理；`agent_settled` 内延迟唤醒若在 `before_agent_start` 前预检失败，也可能需要新用户输入解开唤醒闩。普通空闲启动已有原生 busy guard 后立即释放本地闩，失败不阻挡后续新来信。这里不靠超时或轮询猜测压缩/settled 是否结束。

send 先追加 accepted，再唤醒/投递，最多等待 ~5s 读取确认：窗口内读到返回 delivered，否则保持 accepted 并附 `readState` 说明未确认的原因（`queued` 表示接收方忙、消息排在它的回合后；`unconfirmed` 表示接收方空闲却未冲刷，值得查证）；终态 delivered/dropped/failed 只能前进不能倒退，关闭/退出造成的 dropped 不会被晚到 delivered 事件复活。目标上下文 message hook 用 Message ID 提供相关证据；接收方在读之前结束（close/exit/spawn_failed）时，其名下仍 accepted/unknown 且无 readAt 的入站消息记为 dropped。interrupt 不再丢弃排队消息：它只暂停当前回合，接收方之后仍能读到已发给它的内容。终态 `delivered`/`dropped` 由会唤醒发送方的回执系统消息送达，硬失败 `failed` 由 send 内联返回；晚到 delivered 不被 timeout 降级。没有 responded、task_complete 或工作成功状态。

followUp 在接收方原生回合结束后处理；steer 在工具调用后的安全边界插入，不强制中止工具。普通 assistant 输出留在原生历史，不自动广播；主动报告由 Skill 引导 agent_send。

任何方向的消息都可设置 `expectsReply=true`，此时 `replyWithinMs`（1min–24h，缺省 20min）创建一个按 `messageId` 维护的独立 Watchdog。首次 `replyDueAt = createdAt + replyWithinMs`，从发送时刻起算、排队等待计入。进度消息不带 `replyToMessageId`，不会解除请求；最终报告带上请求 ID，才会写入 `doneAt` 并 disarm 对应 Watchdog。接收方通过来信的 messageId、createdAt、expectsReply 和 replyWithinMs 知道请求语义。

- **回复**：`replyToMessageId` 指向本请求、且 `readAt ≤ 回复 createdAt` → `doneAt` + disarm；未读消息不被回复解除，若回复先入库，read 落库时反向补判。
- **终态**：消息进入 `failed`/`dropped`（发送被拒，或接收方退出丢弃未读入站），由投递状态通道负责，不再计时；`unknown` 保留计时（投递未决，到期仍告警）。
- **干预**：`agent_interrupt` 成功时解除**调用方名下**未完成 bound；读后 turn_error 解除**直接父级名下** bound，其他请求仍各自计时。
- **关闭**：`agent_close` 成功时解除**调用方名下**、目标子树内已读取请求的 bound，并持久化 `completionCancelledAt`；消息仍保留 `delivered`。
- **清理**：manager dispose 全部取消；restore 按 `messageId` 恢复所有请求 Watchdog，未到期按剩余时间重排，已到期补发并自动延期。

到期不等于告警：触发时再核对记录，已 done/取消/终态静默跳过；发送方无 live runtime 时不写 `replyAlertedAt`，留待 restore 重试。告警经 `deliverWatchdogAlert` 发给消息发送方，每次自动延期递增 `replyAlertCount`，附未读/已读未回证据与当前 activity/state；不改 status/activity/state，不 interrupt、不杀进程。告警后关联回复仍补记 `doneAt`。

## 生命周期

interrupt 对一个后代执行 abort，只暂停它的当前回合；保留身份、会话、进程、后代及 box 中未读的入站消息。中断后停在 idle，不自动处理旧缓存；下一次显式输入或新来信恢复投递。abort 等当前原生运行进入 idle 才返回；原生执行迟迟未结束时可能超过 RPC 超时，此时报 `PI_SUBAGENT_ABORT_PENDING`（已请求暂停、完成情况未确认），不报失败。中断不是按 Message ID 撤回，已提交消息与已发生副作用不回滚。

close 先标记整棵后代树 closing，等待启动边界，逐进程确认退出后标记 closed；退出不能证明则 unknown。即使 beginClose 写入失败，也必须按先前持有的后代快照尝试 teardown，随后报告持久化失败。

父退出触发停止整树，不把关系 deliberate-close。core 活着时主动 close 下游；root 死亡靠 RPC disconnect 和 child 直接父 watchdog，不增加 reaper。停止中的唤醒等待旧退出；停止发生在原生启动途中则不能把已退出 runtime 标成 open。

reload（`session_shutdown/session_start` 的 `reason: "reload"`，入口不限：`/reload-runtime`、TUI `/reload`、其他扩展的 `ctx.reload()`）不停止子 Agent。旧代把自己创建的对象全部清理，只以纯数据交给新代：根反复广播 `parent_reloading` 直到所有连接 ack（之后子 Agent 把出站帧排队）且在飞桥接请求全部结束，未能静默就退回停止子树；然后`manager.handoff` 对每个 open 后代 `detach`（FIFO 读写端、bridge 凭证、未读完的半行、跨 reload 的 turn error），根自己收件箱里未提交的条目也一并带走；记录按 root session ID 放进 `globalThis`，10 秒内没人取走就按身份 SIGTERM。新代先登记凭证、`restore({ liveAgentIds })` 让这些 Agent 保持 open、其 accepted 消息不降级，再同步完成 attach（订阅 bridge、接上 FIFO）后才 listen；子 Agent 重连后补发排队帧，FIFO 里积压的 RPC 事件按序回放。接管后根经 RPC `prompt` 发 `/pi-subagent-reload`：子 Agent 等当前回合结束，与根做 `reloading/reloading_ack` 握手（ack 后根把发给它的帧排队，有时限），把收件箱里未提交的条目交给新实例，reload，新实例用环境变量里的同一凭证重连并取回条目。接管作为 agent operation 运行，接管未完成时的下一次 reload 退回停止子树，同一进程不会同时归两代管。任何一个后代处于状态变化中或不可 detach，就整体退回普通 shutdown（停止子树）。细节与验证见 [reload 计划](reload-plan.md)。

恢复只做 projection，原 live state 归 stopped，未确认消息归 unknown，不 spawn/重放。send 懒唤醒 stopped 祖先和目标，同 ID/session/config，祖先不收输入。closed 只能显式 resume，closed 祖先先恢复；unknown 不可重复启动。

## 读取与兼容

read 即时返回六类记录：user、assistant 可见文本、agent_message 追加状态、tool_call、tool_result、event。调用和结果用原生 toolCallId 关联，assistant 文本不重复工具调用；跳过 hidden reasoning、原始传输和重复来信 custom message。

游标绑定 Agent/类型过滤器，并分别记住 root/native 追加流位置。分页保留晚到状态更新，不能仅用可变 Message ID 去重。页内按时间归并；晚追加记录时间早于此前页也不会丢失，不保证跨两个文件的全局因果排序。输出有单字段/数组/深度截断，并限制每项遍历 512 节点、字符串/键总预算 32768 字符；原生文件当前仍整文件读取，不是超大历史流式索引。常见敏感结构键脱敏，不保证识别用户写在可见文本中的秘密。

新 envelope version 2 沿用 custom type `pi-subagent.state.v1`，使旧 reader 明确拒绝新版。新 reader 校验 v1/v2 root/sequence/图关系，v1 仅投影 Agent/Message，缺 name 用稳定 ID 派生名，忽略过时工具与任务字段。历史 Task envelope 校验后跳过，不执行、不转换成消息、不迁移回写旧文件。旧 child 模型对话不会被擦除，因此必须单独验证旧上下文中的新消息行为。

## 权威、错误与验证边界

原 root ID/path 决定权威，fork 只读不接管。独占 owner 冲突拒绝启动；残留标记仅在 owner 可证明消亡（pid 不存在或 pidIdentity 不符）或标记损坏且过龄时回收，活 owner 与不可验证标记保持冲突。启动失败原因（如 `ROOT_OWNER_CONFLICT`、`PI_SUBAGENT_CHILD_SESSION_OPENED`、`PI_SUBAGENT_SESSION_FILE_MISSING`）会透传进工具的 `PI_SUBAGENT_SESSION_NOT_STARTED` 错误文本，保证第二个进程能直接看到拒绝原因。持久化生命周期错误 sticky fail-closed，但退出仍尽力处理所有拥有进程。

Agent/Message 不设历史累计数量上限；创建、发消息和恢复均不会因为旧记录数量拒绝操作，也不做自动淘汰。输入大小与查询分页限制保留。当前恢复与原生历史读取仍随历史量增长，未承诺超大历史的固定内存或延迟。UDS/stdio 无跨进程事务，原生 append 无 fsync；不保证掉电耐久、exactly-once 或模型业务正确性。严格退出 oracle <=3 秒，不允许观察者补杀后代制造通过。四进程与 Linux 缺口保留，验证见[路线](roadmap.md)。
