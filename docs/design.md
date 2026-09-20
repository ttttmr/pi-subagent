# Agent-only 设计

状态：Agent-only 基线、`agent_config`、runtime fault 通知与消息完成上限看门狗已实现；验收结果与保留缺口见[新版验证记录](validation/agent-only.md)。公共接口以 [README](../README.md#ten-tools) 和[Agent 配置计划](agent-config-plan.md)为准。

## 架构和原生事实

一个 root Pi extension 中的 `AgentManager` 管理整棵逻辑树。每个 child 是独立 `pi --mode rpc` 与原生 session，嵌套请求仍回到同一个 root core，不复制 manager。

- `core/state.ts`：Agent/Message projection、树权限、恢复校验、列表与状态。
- `core/manager.ts`：异步投递、逐层唤醒、代次隔离、interrupt/close/resume/退出清理。
- `native/state-store.ts`：仅经 `pi.appendEntry` 写注册表、完整 `getEntries` 恢复；不使用 active branch 回滚外部事实。
- `native/agent-history.ts`：root 注册表 + child 原生物理历史的有界投影。
- `rpc/agent-runtime.ts`：RPC 进程拥有者、实际 model/name 验证、open Agent 的 model/thinking 配置回读、队列控制、事件观察与退出确认。thinking 按 Pi 模型能力规范化，实际值回写注册表。stdin RPC 承载 Pi 原生控制动词（`get_state`/`set_model`/`set_thinking_level`/`abort`）。
- `bridge/`、`child-extension.ts`：每树一个 UDS，单 Agent/代次认证，AbortSignal 感知请求；直接父身份 watchdog 只关闭自己。父→子的会话投递（`inbound_message`、通知、`close_request`）全部走这条数据面，不再使用扩展命令。
- `tool-contract.ts`、`skills/agent-coordination/`：共享十工具合同与轻量工作流说明。

root 原生 custom entries 是注册表唯一事实来源，child 原生 session 是其对话来源。child session 由 Pi 原生 `SessionManager` 分配 id 与文件名（`<timestamp>_<sessionId>.jsonl`），与 root 同目录；child `agentId` 就是它的 Pi session id，header 的 `parentSession` 指向直接父 Agent 的 session 文件，因此 `/resume` 里子会话缩进挂在父会话下。启动时注入的 `<child>.system.md` 与之同级；owner 标记在 root session 文件旁。owner 标记只做独占，不是第二份注册表。root 首个真实 assistant 前不能确认原生持久化前提时，拒绝产生外部副作用；不伪造 session 刷盘。子会话可被 `pi -c`/`/resume` 直接打开：入口检测到 header 的 `parentSession` 时只读、不接管成新树，避免与真 root 同时写同一文件；若子会话文件被删除后由裸 append 重建（无 header），启动以 `PI_SUBAGENT_CHILD_SESSION_INVALID` 拒绝复用。这个 id 对齐只作用于新会话：改动前写入的 child 记录仍指向旧 `pi-subagent/<parentAgentId>-<uuid>.jsonl`，其 header id 是当时 Pi 自己的 session id，与 `agentId` 不等；`childSessionFile` 路径始终是权威，恢复只校验首行是合法 header，不因 id 不同而拒绝。该 guard 也会命中原生 fork/clone 血统但仍带 `parentSession` 且无本插件注册表的 session（空 fork、跨项目 `forkFrom` 等）：此时按只读处理，这是有意的保守取舍，避免误判为 root 后与真 root 双写。

## 交互与消息流

### 拓扑：每 child 两条通道

```text
┌──────────────────────── root Pi 进程 ────────────────────────┐
│ AgentManager + StateCore（注册表唯一事实，native entries）     │
│ MessageDeadlineWatchdog（按 source→target 有向边计时）       │
│ RootRuntime：root 自己的会话（MessageBox → pi.sendMessage）   │
│ BridgeServer：每树一个 UDS（tmp/pi-subagent/<rootSid>.sock）  │
└───────┬───────────────────────────────────────┬─────────────┘
        │ stdio JSONL RPC（控制面）              │ UDS bridge（数据面，hello 认证）
        │ 下发：get_state / set_model /          │ 父→子：inbound_message、close_request、
        │   set_thinking_level / abort；         │   delivery_receipt、turn_error、
        │ 兜底：stdin EOF                        │   runtime_fault、watchdog_alert
        │ 事件：agent_start、tool_*、            │ 子→父：message、child_create、child_action、
        │   compaction/retry、agent_end、        │   inbound_result（入队 ack）、
        │   agent_settled、rpc_*                 │   delivered（已读确认）、close
┌───────┴───────────────────────────────────────┴─────────────┐
│ child = 独立 `pi --mode rpc` 进程                              │
│ child-extension：BridgeClient + MessageBox + ParentWatchdog    │
└──────────────────────────────────────────────────────────────┘
```

所有 child 的 `agent_*` 工具调用都经 bridge 回到同一个 root AgentManager；嵌套 send 不复制 manager，只在 root 汇聚后再按目标分发。

### send 时序（父 → child）

```text
agent_send ─► manager.send
  │ ① acceptMessage：向下委派持久化 status=accepted + doneWithinMs（缺省 30min）；向上报告仅持久化消息
  │ ② deadlines.arm(message)（仅向下；同一 source→target 覆盖旧 Watchdog）
  │ ③ deliver → wakeChain（懒唤醒 stopped 祖先与目标）→ NativeProcessRuntime.send
  │       │── inbound_message ─────────────► child extension
  │       │                                    │ MessageBox.enqueue ◄─ 接受点
  │       │◄── inbound_result(accepted) ──────┤（ack 只证明进了入站管道）
  │       │                                    │ flush：200ms 窗口 / 满 8 条 /
  │       │                                    │   steer 立即；仅批末 triggerTurn
  │       │                                    │ message_end 钩子（注入进会话=已读）
  │       │◄── delivered ─────────────────────┤
  │       ▼ 等读确认 ≤5s（READ_CONFIRM_TIMEOUT）
  └─ 返回：delivered(read) │ accepted(queued/unconfirmed) │ failed │ unknown
          failed/dropped → deadlines.disarm
```

send 已按 queued 返回后，`delivered` 帧走生命周期事件通道：`markDelivered`（写 readAt）+ 给发送方推一次 `delivery_receipt` 唤醒；完成判据是回信，readAt 只是回信解除的前提。目标为 root 时走同一条 `manager.send`，只是 `RootRuntime.send` 的末公里是 root 自己的 MessageBox。

### 回流通知：统一经接收方 MessageBox 唤醒会话

```text
事件源                          manager               接收方会话注入
────────────────────────────────────────────────────────────────────
queued 消息后被读 / 未读被丢弃  → notifyOutcome      → delivery_receipt
settled 回合带 model/provider 错 → notifyTurnError    → turn_error（直接父）
RPC/bridge/control 确定性故障   → notifyRuntimeFault → runtime_fault（直接父）
doneWithinMs 到期未收到回复      → notifyWatchdogAlert→ watchdog_alert（消息发送方）
                                  → 自动复制并推进同一 source→target Watchdog
普通来信                        → 目标 runtime.send  → pi-subagent-message（root display:true / child false）
                                   │
                                   ▼
   RootRuntime.box.enqueue ／ bridge 帧 → child box.enqueue
   → pi.sendMessage（display:true，followUp，批末 triggerTurn）
```

通知与来信共用同一个 MessageBox 合批窗口，一阵突发只唤醒接收方一个回合；回执是尽力送达的簿记，不改变投递状态机。

### doneWithinMs 计时器生命周期

```text
arm（send 时；同一 source→target 覆盖旧 Watchdog）
  │ deadline = deadlineAt（首次为 createdAt + doneWithinMs，含排队）
  │ 完成判据 = 收到回信：settle 不算（可能在等自己的 subagent），回复才算
  ├─取消·回复：接收方→发送方任何消息，且 readAt ≤ 回信 createdAt → doneAt + disarm
  ├─取消·终态：failed / dropped（发送被拒、接收方退出丢未读入站）
  ├─取消·干预：interrupt 成功解除调用方名下 bound；
  │             读后 turn_error 解除直接父级名下 bound（父级已被唤醒）
  ├─取消·关闭：agent_close 成功解除调用方名下、目标子树内已读取消息的 bound，持久化 completionCancelledAt
  ├─取消·替换：同一 source→target 的新消息覆盖旧 Watchdog；不同来源各自保留
  ├─取消·清理：dispose；restore 按有向边只恢复最新 Watchdog，未到期按剩余时间重排，已到期补发并自动延期
  └─到期 → 守卫：done | cancelled | failed | dropped 静默跳过；
           发送方无 live runtime → 不写 alert/deadline，留待 restore 重试
           └► watchdog_alert 给发送方（附 unread / read-no-reply 证据与当前 activity/state）
              → 持久化 deadlineAlertedAt/alertCount，deadlineAt 自动推进一个 doneWithinMs 周期
              → 复制同一 source→target Watchdog；告警不改 status/activity/state，不 interrupt，不杀进程
              → 后续回复仍补记 doneAt（alerted, replied later）
```

### 关闭与父死

```text
close：manager 标整树 closing → runtime.close
  → bridge close_request → child：停 ParentWatchdog、dispose box、
    回 close 帧、ctx.shutdown → rpc_exit 确认 → closed
  wedged 时 stdin EOF 兜底；退出无法证明 → unknown

父死：child 的 ParentWatchdog 每 100ms 校验 parentPid 启动身份，或 bridge 断开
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

接收方最后一公里按会话合批（`core/message-box.ts`）：所有要注入本会话上下文的消息先进缓存窗，窗口从批内第一条起算（非 debounce，延迟有界），一批在一次 flush 中按序注入、只有最后一条带 triggerTurn，因此空闲接收方用同一个回合读到整批突发；满容量或 steer 立即 flush（steer 语义就是立刻到达当前回合，顺带带出已缓存消息）；单条注入失败不拖垮批内其它条目。关闭路径 dispose 后残余与后续到达一并丢弃。发送方不可见合批：ack/delivered 语义不变。

send 先追加 accepted，再唤醒/投递，最多等待 ~5s 读取确认：窗口内读到返回 delivered，否则保持 accepted 并附 `readState` 说明未确认的原因（`queued` 表示接收方忙、消息排在它的回合后；`unconfirmed` 表示接收方空闲却未冲刷，值得查证）；终态 delivered/dropped/failed 只能前进不能倒退，关闭/退出造成的 dropped 不会被晚到 delivered 事件复活。目标上下文 message hook 用 Message ID 提供相关证据；接收方在读之前结束（close/exit/spawn_failed）时，其名下仍 accepted/unknown 且无 readAt 的入站消息记为 dropped。interrupt 不再丢弃排队消息：它只暂停当前回合，接收方之后仍能读到已发给它的内容。终态 `delivered`/`dropped` 由会唤醒发送方的回执系统消息送达，硬失败 `failed` 由 send 内联返回；晚到 delivered 不被 timeout 降级。没有 responded、task_complete 或工作成功状态。

followUp 在接收方原生回合结束后处理；steer 在工具调用后的安全边界插入，不强制中止工具。普通 assistant 输出留在原生历史，不自动广播；主动报告由 Skill 引导 agent_send。

每条父→后代委派消息携带完成上限 `doneWithinMs`（整数 1min–24h，缺省 30min），首次 deadline = `createdAt + doneWithinMs`，从发送时刻起算、排队等待计入。它衡量的是"委派后多久收到回复"：接收方可以把活转给自己的 subagent 再 idle 等待，所以回合 settle 不算完成，回复才算。子→父的报告只做投递，不携带完成等待。manager 持有的 `MessageDeadlineWatchdog`（`core/watchdog.ts`）按发送方→接收方有向边维护一个活动 Watchdog：同一来源对同一目标的新消息覆盖旧 Watchdog，不同来源互不覆盖；到期后自动推进 deadline 并复制 Watchdog，直到回复或显式终止。它永不作用于 Agent，只在到期时上报发送方。

- **回复**：接收方向发送方发出任何消息且 `readAt ≤ 回信 createdAt` → `doneAt` + disarm，以回信被 accept 入库为准（不要求送达——接收方的报告义务以发出为界）。不要求 replyTo 关联——回信本身就代表委派有了交代；未读消息不被回信解除（`readAt` 必须已存在；若回信先于 readAt 入库，read 落库时反向补判）。
- **终态**：消息进入 `failed`/`dropped`（发送被拒，或接收方退出丢弃未读入站），由投递状态通道负责，不再计时；`unknown` 保留计时（投递未决，到期仍告警）。
- **干预**：`agent_interrupt` 成功时解除**调用方名下**未完成 bound——调用方已手动接管，其他 owner 的 bound 保留计时、到期各自告警；读后 turn_error 只解除**直接父级名下** bound（父级已被 turn_error 唤醒，不重复告警），未读 bound 同样保留。
- **关闭**：`agent_close` 成功时解除**调用方名下**、目标子树内已读取消息的 bound，并持久化 `completionCancelledAt`；消息仍保留 `delivered`，不伪装成回复或丢弃。
- **清理**：manager dispose 全部取消（计时器 unref，不阻止进程退出）；restore 按 source→target 有向边只恢复最新 Watchdog，未到期按剩余时间重排，已到期补发并自动延期。

到期不等于告警：触发时再核对记录，已 done/取消/终态静默跳过；发送方无 live runtime 时不写 alert/deadline，留待 restore 重试而非丢警。告警经 `deliverWatchdogAlert` 发给消息发送方（谁设上限谁收），每次自动延期都有递增 `alertCount`，附未读/已读未回证据与当前 activity/state；不改 status/activity/state，不 interrupt 不杀进程；告警后回复仍补记 `doneAt`（"alerted, replied later"）。

## 生命周期

interrupt 对一个后代执行 abort，只暂停它的当前回合；保留身份、会话、进程、后代及排队未读的入站消息。消息继续保留在原生队列中，接收方在下一次处理输入时读到，并接着执行那个排队回合。abort 要等子进程变为 idle，因此会在队列排空后才返回；排队回合过长可能超过 RPC 超时，此时报 `PI_SUBAGENT_ABORT_PENDING`（已请求暂停、完成情况未确认），不报失败。共享原生队列不是按 Message ID 撤回，已发生副作用不回滚。

close 先标记整棵后代树 closing，等待启动边界，逐进程确认退出后标记 closed；退出不能证明则 unknown。即使 beginClose 写入失败，也必须按先前持有的后代快照尝试 teardown，随后报告持久化失败。

父退出触发停止整树，不把关系 deliberate-close。core 活着时主动 close 下游；root 死亡靠 RPC disconnect 和 child 直接父 watchdog，不增加 reaper。停止中的唤醒等待旧退出；停止发生在原生启动途中则不能把已退出 runtime 标成 open。

恢复只做 projection，原 live state 归 stopped，未确认消息归 unknown，不 spawn/重放。send 懒唤醒 stopped 祖先和目标，同 ID/session/config，祖先不收输入。closed 只能显式 resume，closed 祖先先恢复；unknown 不可重复启动。

## 读取与兼容

read 即时返回六类记录：user、assistant 可见文本、agent_message 追加状态、tool_call、tool_result、event。调用和结果用原生 toolCallId 关联，assistant 文本不重复工具调用；跳过 hidden reasoning、原始传输和重复来信 custom message。

游标绑定 Agent/类型过滤器，并分别记住 root/native 追加流位置。分页保留晚到状态更新，不能仅用可变 Message ID 去重。页内按时间归并；晚追加记录时间早于此前页也不会丢失，不保证跨两个文件的全局因果排序。输出有单字段/数组/深度截断，并限制每项遍历 512 节点、字符串/键总预算 32768 字符；原生文件当前仍整文件读取，不是超大历史流式索引。常见敏感结构键脱敏，不保证识别用户写在可见文本中的秘密。

新 envelope version 2 沿用 custom type `pi-subagent.state.v1`，使旧 reader 明确拒绝新版。新 reader 校验 v1/v2 root/sequence/图关系，v1 仅投影 Agent/Message，缺 name 用稳定 ID 派生名，忽略过时工具与任务字段。历史 Task envelope 校验后跳过，不执行、不转换成消息、不迁移回写旧文件。旧 child 模型对话不会被擦除，因此必须单独验证旧上下文中的新消息行为。

## 权威、错误与验证边界

原 root ID/path 决定权威，fork 只读不接管。独占 owner 冲突拒绝启动；残留标记仅在 owner 可证明消亡（pid 不存在或 pidIdentity 不符）或标记损坏且过龄时回收，活 owner 与不可验证标记保持冲突。启动失败原因（如 `ROOT_OWNER_CONFLICT`、`PI_SUBAGENT_CHILD_SESSION_OPENED`、`PI_SUBAGENT_SESSION_FILE_MISSING`）会透传进工具的 `PI_SUBAGENT_SESSION_NOT_STARTED` 错误文本，保证第二个进程能直接看到拒绝原因。持久化生命周期错误 sticky fail-closed，但退出仍尽力处理所有拥有进程。

资源上限为每树 128 个 Agent 和 2048 条 Message（包括历史记录）；达到上限拒绝新增，不做自动淘汰。UDS/stdio 无跨进程事务，原生 append 无 fsync；不保证掉电耐久、exactly-once 或模型业务正确性。严格退出 oracle <=3 秒，不允许观察者补杀后代制造通过。四进程与 Linux 缺口保留，验证见[路线](roadmap.md)。
