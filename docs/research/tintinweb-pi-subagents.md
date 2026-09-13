# tintinweb/pi-subagents 独立参考研究

- 目标：`https://github.com/tintinweb/pi-subagents`
- 默认分支：`master`
- examined commit：`e955e29c51b7a6cce37e1108cd2d6c57a77e151c`
- 检查时间：`2026-09-13T09:07:53Z`
- 快照：`.local/research/tintinweb-source/`，浅克隆；未执行下载仓库代码或测试。
- 证据标记：**代码确认**、**文档确认**、**假设/推断**、**未找到/未知**。缺少测试不等于功能不存在。

## 执行摘要

1. **代码确认：这是 Pi 进程内扩展，不是独立 daemon 或每 Agent 一个 OS 进程。** Agent 通过 `createAgentSession` 建立 SDK 会话；所谓 RPC 是同一进程 `pi.events` 总线。Workflow 另开一个 worker thread 执行编排脚本，但子 Agent 仍由主扩展的 `AgentManager` 承载。
2. **代码确认：嵌套、所有权、三层传播和并发避免死锁做得较完整；但产品语义不同。** `allowed_subagents` 默认关闭，默认深度为 2；子 Agent 可调用自己的 `Agent`/`get_subagent_result`/`steer_subagent`。然而子 Agent 完成（不仅是 Agent 退出）时，`abortOwnedChildren()` 会停止后代；这直接不符合“任务完成/空闲不等 Agent 退出”。
3. **代码确认/未找到：它不是稳定 Agent 身份与可靠消息系统。** 每次新 spawn 生成随机 `AgentRecord.id`；复用内存记录时 ID 保留，记录被清理后从 session 文件重开会得到新 ID，仅 handle 可 reclaim。没有持久 Agent ID、收件箱事件日志、消息游标、端到端投递阶段或结构化问答协议；`get_subagent_result` 是读取 record 并抑制通知。

## 来源、许可证与维护状态

- GitHub API 确认默认分支为 `master`，`archived=false`，许可证为 MIT；`LICENSE` 和 `package.json` 也写明 MIT。
- GitHub API 在检查时报告：最近一次提交 `e955e29...`（2026-09-03，修复小写 `workflow` 冲突检测），此前有 2026-08-27 的 lint/版本提交；最近 release 为 `v0.19.0`；仓库 `pushed_at=2026-09-03`、`updated_at=2026-09-12`，并存在 `.github/workflows/ci.yml`。这只是“最近有提交、非归档、存在 CI”的可观察证据，**不推断未来维护承诺或质量**。
- MIT 允许概念和代码的再利用、修改、分发，但复制实质代码必须保留版权声明和 MIT 许可文本；软件按现状提供且无担保。概念借鉴不触发代码复制义务。

## 1. 架构、扩展集成、SDK / RPC / 进程

- **代码确认**：入口是 `src/index.ts` 的 Pi extension；`AgentManager` 保存进程内 `Map<string, AgentRecord>`，`src/agent-runner.ts` 调用 Pi SDK 的 `createAgentSession`、`SessionManager`、`DefaultResourceLoader`。Agent 的 model、tool、extension、session 都在本地扩展进程管理。
- **代码确认**：跨扩展接口是 `subagents:rpc:ping|spawn|stop|consume`。`handleRpc()` 通过同一个 `pi.events.emit` 回 reply channel；`docs/rpc.md` 明确称其为 in-process、同步 event bus，不跨进程，也不穿越真实 RPC 边界。
- **代码确认**：Workflow 用 `new Worker(WORKER_SOURCE, { eval: true })` 执行脚本；worker 只能向 host 发 `call`，host 再调用 `WorkflowHost.spawnAgent`/`AgentManager`。worker thread 的主要价值是脚本失控时可 `worker.terminate()`，不是 Agent 隔离。
- **代码确认**：worktree 的 Git 操作经 `pi.exec` 调用外部 `git`；普通 Agent 没有独立 OS worker。源代码未发现 Orca、tmux、PTY 内部依赖。
- **与目标的关系**：不依赖项目外部编排器这一点可复用；但它会读取 cwd 下 `.pi/agents`、`.agents/agents`、全局 agents 和项目设置，故不是“与项目上下文完全无关”的实现。

## 2. Agent / session / task 身份与复用

- **代码确认**：`AgentRecord.id` 是 `randomUUID().slice(0, 17)`，每次 `spawn()` 新建；`handle` 是类型名加编号，`alias` 来自 `name`，二者共享命名空间。嵌套/workflow child 没有 top-level handle。
- **代码确认**：普通 `resume(id, prompt)` 在原 `AgentRecord.session` 上继续，因而该记录 ID 不变；后台 resume 会重置本轮状态并新建本轮 `AbortController`，避免并发 resume 覆盖控制器。
- **代码确认**：记录被十分钟清理后仅保存 `AgentTombstone`（handle、原 id、类型、描述、session 文件）；重开通过 `SessionManager.open()` 重新 spawn，manager 会得到新 ID，`reclaim` 只恢复 handle/alias。`/new` 或 session switch 会清除 records/tombstones。
- **结论**：这是“可复用会话 + 会话内 handle”，不是需求所需的稳定、持久、可重启不变的 Agent identity。`AgentRecord` 也没有独立的通用 Task ID；一轮只是 record 当前 status/result。Workflow 另有 `wf_...` run ID 与 `wf-agent-N`（仅该 workflow run 内）。

## 3. 父子生命周期、正常退出、崩溃、SIGKILL、嵌套清理

- **代码确认**：`AgentManager.settleRun()` 成功或失败后调用 `abortOwnedChildren(id)`；该函数按 `parentAgentId` 逐层 `abort()`。foreground/background resume 的 settle 路径也调用它。因此**父一轮任务完成、失败或 resume turn 结束就会停止其嵌套 children**。
- **代码确认**：父调用的 `AbortSignal` 会转发到 child；`abort()` 触发 child session 的 `abort()` 并把状态改为 `stopped`。`session_shutdown` 时扩展先 abort workflow、`abortAll()`，再 await 各 child session 的 shutdown handler 和 dispose；worktree cleanup 是 best-effort。
- **不符合目标的关键点**：用户确认的是“父 Agent 退出才级联，任务完成/idle 不算退出”。上游把 settle/完成当作嵌套 owner 的结束，无法保留空闲 parent 下的 descendants。
- **未找到/未知**：没有每 Agent OS process、父死亡检测、独立 SIGKILL handler 或 crash supervisor。整个 Agent session 在同一 Pi 进程；Pi 被 SIGKILL 时所有同进程对象一并消失，但不会产生可信退出记录。`dispose()` 中的 `git worktree prune` 不能在 SIGKILL 后运行；任意 shell 脱管进程也不在插件的可控资源集合内。
- **风险**：正常 settle 的传递式 abort 能避免隐藏 children 烧 token；异常强杀/电源故障会留下未知任务状态、未清理 worktree 或外部子进程，不能宣称无 orphan。

## 4. 上游/下游消息、寻址、wake/steer/followup、读取与完成、队列

- **代码确认**：创建时只有 prompt；运行中 `steer_subagent` 调 `session.steer(message)`，语义是当前 tool execution 后插入一个 user message。session 尚未建立时暂存 `pendingSteers[]`，建立时按顺序 flush。
- **代码确认**：结果存在 `AgentRecord.result/error/status`，由 inline tool result、completion notification 或 `get_subagent_result` 返回；寻址可用显式 Agent ID 或 top-level handle/alias。嵌套控制要求 `record.parentAgentId === calling parentAgentId`。
- **代码确认**：`subagents:completed`/`subagents:failed` 事件先发，随后按 `resultConsumed` 决定是否向父 session 发通知；`get_subagent_result` 在 settled 后设置 `resultConsumed` 并取消 nudge。RPC `consume` 专门解决“消费者已经转发结果、通知又重复唤醒父 Agent”的竞态。
- **缺失/未知**：没有 Message ID、固定 inbox、每 inbox 顺序、read cursor、accepted/delivered/processed/completed 多阶段回执、显式 reply-to 或业务 ACK。`consume` 是“已处理 record 的通知”，不是消息读取确认；steer 没有可关联回复 ID。
- **队列**：top-level background 有 `maxConcurrent`（默认 10）队列；可阻塞 foreground 有独立可选池；nested child 不占这两个池以避免 parent 等 child 的自锁。Workflow 有独立 semaphore、1000 Agent cap、每次 parallel/pipeline 4096 item cap。消息本身没有容量/背压队列；nested 横向宽度没有独立上限。

## 5. 嵌套、并行、每 Agent 的 child discovery/status

- **代码确认**：custom agent 通过 `allowed_subagents: all|[types]` 获得 scoped 三工具，默认不注入；`maxSubagentDepth` 默认 2，即 main → child(depth 1) → grandchild(depth 2)。类型未知、禁用或不在 allowlist 会拒绝，不使用 top-level fallback。
- **代码确认**：每层 child 的工具 context 带自己的 `parentAgentId`、depth、config root；manager 逐层折叠 nested usage 到 ancestors。nested child 不能被 top-level UI、lifecycle event、RPC 或 `@handle` 直接看见。
- **代码确认**：创建者可以用已知 ID `get_subagent_result`、`steer_subagent`、resume 自己直接拥有的 child；所有权检查有效。**未找到** `listChildren`/`listDescendants`/按 parent 查询 API；因此“每个 Agent 能检查自己创建的全部 child 及状态”仅部分满足：有 record lookup，不会自动发现全部 child。
- **代码确认/测试确认**：`test/nested-delegation-e2e.test.ts` 用 faux model 实测了 parent → orchestrator → leaf 两跳结果回传、nested tool 注入、background child 按 ID 等待及 transcript。它证明三层调用路径，不证明稳定身份、退出语义或 child enumeration。
- **并行**：普通 Agent tool 多次调用可并发；Workflow `parallel()` 有 barrier，`pipeline()` 无 stage barrier；Workflow children 归 workflow card 并避开 session pool。宽度仍由调用方和 caps 决定。

## 6. 取消、超时、结构化问题、死锁

- **代码确认**：Agent 级取消为 `AbortSignal` → `session.abort()`；`max_turns` 先 steer 要求收尾，超过 grace turns 才 hard abort。通用 Agent 没有 wall-clock timeout；Workflow gate 默认 10 分钟，worker abort 可 terminate；Workflow 另有 pause/skip/retry。
- **代码确认**：`structuredOutput`/`StructuredOutput` 工具可使 child 返回编译并验证过的 JSON；runner 在没得到结构化输出时可补发一次 prompt，Workflow host 还会再次 schema-check。它是结构化结果，不是“需要父回复才能继续”的 question。
- **未找到/未知**：没有一等的 question、question ID、reply channel、超时后的等待原因或 deadlock detector。父可 steer 一段文字，但无法表达可靠的问答状态。
- **死锁处理**：nested children不计入 parent 已占的 pool，Workflow semaphore 也不复用 session pool；这是很好的可复用设计。但 parent 等 child、child 再等待 parent 消息的业务互等仍无通用检测/超时。

## 7. 持久化、reload、fork/resume、late events

- **代码确认**：top-level 默认 `rememberAgents=true`，用 `SessionManager.create()` 保存 Pi 原生 session；nested 默认不持久化，除非 agent frontmatter 覆盖。tombstone 让同一 manager/session 中的 `@handle` 在 record eviction 后从 session 文件 reopen。
- **代码确认**：`pi.appendEntry("subagents:record", ...)` 只追加最终历史；session_start/session_before_switch 调 `clearCompleted(true)`，并清空 tombstones；未见从这些 entries 重建 live AgentManager registry 的代码。故 `/reload`/新进程不能自动恢复活动 Agent tree。
- **代码确认**：Workflow journal 是 JSONL，按 call position + payload hash 仅重放 unchanged prefix；失败 entry 截断 prefix；含 `agent({resume})` 的旧 run 整体不 replay；同一 session 限定。worker 禁止 `Date.now()`、`Math.random()`、字符串 code generation 来保持 replay 可重复。
- **代码确认**：系统没有公开 execution-generation 字段。后台 resume 虽拒绝同 record 并发 resume、替换本轮 abort controller，但未见通用 late-event generation 校验；`resultConsumed`/completion notification 只解决特定通知竞态。
- **部分可复用**：原生 SessionManager + append-only workflow journal 是“保留对话、明确不自动重放副作用任务”的好方向；不能把它当作本需求的 Agent identity/recovery 实现。

## 8. model/thinking、cwd/context/tools、安全与信任边界

- **代码确认**：model 优先级是显式参数 > agent frontmatter > parent model；RPC 可在边界把 `provider/modelId` 字符串解析成实际 Model，并可做 model scope 检查。thinking 同样由显式/配置决定，并在 session 建立后记录实际值及 Pi clamp 前的 requested 值。
- **代码确认**：`cwd` 必须是绝对、存在的目录；自定义 cwd 下工具运行，但 `configCwd` 可仍指向 parent project，避免任意 target `.pi` extensions 自动执行。`inherit_context` 不是复制整个 session，而是把 parent 的 user/assistant/compaction summary 文本拼进 prompt；tool results 被跳过。
- **代码确认**：agent frontmatter 可限制 built-in tools、extensions、skills、denylist；`isolated:true` 去掉 extension/skill/nested tools；`isolation:"worktree"` 从 Git HEAD 建临时 copy，变更 commit 到 `pi-agent-*` branch 后删除。插件文档/代码均强调 tool allowlist 和 worktree 不是 OS sandbox。
- **代码确认**：Workflow VM 不注入 host built-ins、关闭 string code generation，并限制可跨 boundary 的值；源码自己明确说这是 deterministic/accident-avoidance boundary，不是 hostile script 的安全边界。任意 shell/tool Agent 仍可能修改项目、启动脱管进程；Pi 的项目扩展和 prompt 文件属于信任输入。

## 9. 测试及其真实覆盖范围

- 快照中有 105 个 `test/**/*.test.ts` 文件；`package.json` 的 `npm test` 是 Vitest 全套。CI 在 Node 22 执行 lint、typecheck、test，并测试 peer floor `0.84.0`；latest Pi job 为 `continue-on-error`。本研究**未执行测试**。
- `test/child-session-shutdown.test.ts` 覆盖 child `session_shutdown` 先于 dispose、等待 handler、3 秒超时；没有 OS crash/SIGKILL。
- `test/agent-manager.test.ts` 覆盖随机 record、queue、abort、resume、steer、usage、worktree cleanup、nested parent settle abort、foreground/background pools；大多是 mock `runAgent`，不证明真实进程故障。
- `test/nested-delegation-e2e.test.ts` 是较强的真实 Pi loader/session + faux model 测试，覆盖两跳嵌套与 background child transcript；没有 child 列表、父 idle 保活、强杀后恢复。
- `test/cross-extension-rpc.test.ts` 主要是 mocked `SpawnCapable` 的 envelope/error/model scope；`test/rpc-lifecycle-gating.test.ts` 覆盖 session_start 才注册；`test/rpc-result-consumption.test.ts` 覆盖 consume/notification race。
- `test/workflow-runtime.test.ts` 覆盖 worker 解析、caps、semaphore、parallel/pipeline、pause/skip/retry、boundary/determinism；workflow e2e 使用 faux/受控 backend，不是实际 provider 故障注入。整体测试对当前功能相当丰富，但目标所需的 crash、跨重载恢复、消息可靠性和三层“父退出而非完成”尚未被测试证明。

## 10. 对本项目需求的 fit matrix

| 我方要求 | 结论 | 证据/差异 |
|---|---|---|
| plugin 独立于 Orca/tmux、Pi extension 集成 | **部分符合** | 未发现 Orca/tmux；但依赖 Pi SDK、项目 cwd/config。 |
| 父 Agent 退出才级联，idle/任务完成不退出 | **不符合** | `settleRun`/resume settle 立即 `abortOwnedChildren`；无独立 Agent-exit 状态。 |
| 任意层父退出都停止全部后代 | **部分符合/未知** | 正常 settle 逐层传递；无 per-process crash/SIGKILL 监督。 |
| 稳定可复用 Agent identity | **不符合** | record ID 每次 spawn 新建；tombstone reopen 仅 reclaim handle。 |
| 同一 Agent 多轮独立 Task | **部分符合** | `resume()` 复用 session；没有一等 Task ID/旧轮隔离状态模型。 |
| 双向、按 ID、不会因下游改变收件箱 | **部分符合** | ID/steer 可用；无固定 inbox、message ID、cursor、delivery phases。 |
| 异步完成通知与结果分离 | **符合一部分** | status/resultConsumed/`subagents:completed`/notification 分离，但不是可靠事件日志。 |
| 三层嵌套 | **代码/测试确认** | `allowed_subagents` + depth 2，real faux e2e 两跳。 |
| 每个 Agent 发现并查询自己全部 children/status | **部分符合** | ownership lookup 有；未找到 child-list/enumeration API。 |
| 取消与资源退出确认分开 | **部分符合** | `abort`/status 与 session dispose 分开；没有强制退出确认/未知状态协议。 |
| reload/crash 恢复，不自动重放副作用 | **部分符合** | 原生 session/workflow journal 好；manager tree 不重建，强杀未知。 |
| 可信来源、实际 model/thinking/cwd/tools 可观察 | **较好符合** | invocation effective write-back、cwd/tool scope、RPC internal-field stripping。 |
| 不宣称 exactly-once / universal losslessness | **符合** | 源码已有 in-process RPC、consume race、journal best-effort 等边界说明。 |

### 可复用的具体思想

1. 以 `WorkflowHost` 这类窄 seam 注入执行后端；把编排脚本、并发 cap、取消和 Agent manager 解耦。
2. 运行时写入 ownership，禁止调用者伪造 `parentAgentId`、workflow 元数据、session path；所有跨边界参数显式校验。
3. 将 Agent 资源、当前 Task、消息/通知和 settled result 分开建模；保存实际生效 model/thinking，而不是只保存请求。
4. 嵌套 child 不重复占用 parent 已占的 pool；对 workflow 使用独立 semaphore；为结构化结果做 host-side 二次验证。
5. 用原生会话保存对话；对可重放编排使用 position+input hash 的 prefix journal，并对失败/副作用任务保守停止。
6. worktree gate 在 cleanup 前执行，避免验证到错误的主树；这是很具体且可移植的生命周期 hook。

### 明确不采用的思想与 trade-off

- 不采用“任务 settle 即 owner 结束并杀 descendants”；它与已确认父退出语义相反。
- 不采用仅 handle 维持身份、十分钟 tombstone、session 切换即清空 registry；本项目需要持久 Agent ID 与显式恢复关系。
- 不把 in-process `pi.events` RPC 当可靠消息通道；它可作为适配层，但可靠记录必须在独立持久核心完成。
- 不隐藏所有 nested children 以换取简单 UI；应提供 parent-scoped child listing，隐藏展示不应等于不可观察。
- 不把 VM、tool denylist、worktree 叫作安全 sandbox；任意 shell 的信任边界必须单独说明。

### 最小集成风险

1. 先定义独立于 Pi session 的 `AgentId`、`TaskId`、`MessageId`、execution generation 和 parent relation；否则 resume/reload/late event 会混淆。
2. 必须有单写入者、持久事件/收件箱与游标；明确 `accepted`、`context-injected`、`read/processed`、`completed`，但不承诺 exactly-once。
3. 生命周期核心必须区分 Agent idle、task settled、Agent explicit close、parent exit、unknown/crashed；正常和异常路径都要故障注入。
4. 选定 SDK 同进程、worker process 或 RPC process 后，再验证父死亡传播、SIGKILL、工具子进程和跨平台清理；不可由 JavaScript callback 推断 OS 进程已退出。
5. 为“所有直接 child/后代可查”“问答关联与超时”“恢复不自动重放副作用”编写验收测试，再接 UI/TUI。

## 最强源代码引文（均固定到 examined SHA）

1. [agent-manager.ts L489-L580](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-manager.ts#L489-L580)：spawn 生成随机 ID、记录 handle、队列与 status。
2. [agent-manager.ts L666-L940](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-manager.ts#L666-L940)：session 启动、AbortSignal、有效配置回写、完成/失败 settle。
3. [agent-manager.ts L989-L999](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-manager.ts#L989-L999)：父 settle 递归触发 owned children abort。
4. [agent-manager.ts L1107-L1210](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-manager.ts#L1107-L1210)：resume 与 resumed turn 的 child cleanup。
5. [agent-runner.ts L610-L701](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-runner.ts#L610-L701) 及 [L961-L1040](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-runner.ts#L961-L1040)：Pi SDK session、SessionManager、tools/extensions/model 配置。
6. [nested-tools.ts L146-L421](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/nested-tools.ts#L146-L421)：allowlist、depth、parent ownership、nested result/steer。
7. [cross-extension-rpc.ts L97-L198](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/cross-extension-rpc.ts#L97-L198)：in-process event-bus RPC、stop ownership、consume。
8. [workflow/runtime.ts L585-L762](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/workflow/runtime.ts#L585-L762) 及 [L790-L1130](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/workflow/runtime.ts#L790-L1130)：worker lifecycle、cap、semaphore、abort、replay、skip/retry。
9. [workflow/worker-source.ts L1-L33](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/workflow/worker-source.ts#L1-L33)：worker thread 是脚本 killability/determinism boundary，不是安全 sandbox。
10. [workflow/journal.ts L1-L150](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/workflow/journal.ts#L1-L150) 与 [test/nested-delegation-e2e.test.ts L70-L190](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/test/nested-delegation-e2e.test.ts#L70-L190)：prefix journal 设计与三层 faux e2e 真实覆盖边界。

## 仍需回答的开放问题

1. Pi/插件运行时能否提供可信的“Agent explicit exit”事件，并与 idle、task completion、session shutdown 严格区分？
2. 在同进程 SDK、每 Agent worker process、或 RPC 子进程之间，哪种方案能在 macOS/Linux 上可靠覆盖 parent crash/SIGKILL 与后代清理？
3. 持久 identity、父关系、message inbox/cursor、execution generation 应采用何种本地存储和崩溃原子性？
4. Pi session 中 steering/context injection 的哪一阶段可作为“已进入上下文”证据？模型未读取时如何保留问题而不阻塞控制路径？
5. 恢复、fork、compaction、迟到结果并发时，哪些事件可重放，哪些必须标记 unknown/invalid，如何让副作用任务不自动重跑？
6. child listing 的授权边界应是直接 child、整棵后代树还是按事件摘要；如何分页而不把全文日志塞进模型上下文？
7. 任意 shell、项目扩展、agent prompt 和 worktree 的信任模型如何在产品 UI 中明确表达，而不把工具白名单误称为 sandbox？
