# OpenAI Codex 多智能体/子代理研究报告

> **结论先行**：截至本报告所审计的 `openai/codex` `main` 固定提交
> [`1715e55076737158ba61d43158ede504de6d4ce1`](https://github.com/openai/codex/tree/1715e55076737158ba61d43158ede504de6d4ce1)，Codex 已有一套相当完整的内部 Multi-Agent V2：子代理是同一 Codex 进程内的独立 thread，拥有稳定的 thread ID 和 `/root/...` 路径；消息投递、唤醒、follow-up、状态、持久化拓扑和关闭均有运行时实现。
>
> 它适合借鉴 **Agent/Thread 分离、显式路径寻址、mailbox + turn、持久化父子边、并发容量、状态事件推导和受控恢复**。但它**不能直接满足 Pi 的核心契约**：没有一等的可确认消息 ID/投递回执/处理回执，V2 的 `wait_agent` 不是按目标等待且不返回内容；普通 parent session 被卸载或退出时对子树的级联停止也没有被当前代码充分证明；V2 甚至有专门测试证明会忽略配置的 `agent_max_depth`。Pi 应借鉴数据模型和调度思想，而不是照搬工具语义。

## 1. 范围、版本和证据等级

### 1.1 审计范围

审计了 Codex Rust 核心、protocol、state/agent graph、app-server、TUI，以及官方 Python/TypeScript SDK 的实现和文档。SDK 的公开接口主要是 `thread_start`、`thread_resume`、`thread_fork`、`turn`；在该提交的 SDK 文档/API 中没有 `spawn_agent`、`send_message` 等公开多智能体方法。因此，本文的 V2 主要是 **Codex 模型可调用的内部 tool/runtime 能力**，不是已承诺给 SDK 用户的稳定 API。

官方 Python API 明确将 thread 作为 conversation，并提供独立的 `cwd`、`model`、`model_provider`、`sandbox`、`service_tier` 等启动/恢复参数：[`sdk/python/src/openai_codex/api.py#L135-L253`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/sdk/python/src/openai_codex/api.py#L135-L253)。Python 客户端启动一个 `codex app-server` 子进程并通过 stdio 通信，而不是为每个 thread 启动一个 OS 子进程：[`sdk/python/src/openai_codex/client.py#L215-L276`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/sdk/python/src/openai_codex/client.py#L215-L276)。

### 1.2 证据标记

- **[代码确认]**：固定提交中的实现或测试直接证明。
- **[文档确认]**：固定提交中的官方 SDK/API 文档或工具 description 明确声明。
- **[未知/未证明]**：在审计范围内没有足够证据；不能把“没有找到”当作安全保证。

代码引用均为 commit-pinned GitHub 链接；行号对应上述提交，不使用可变的 `main` 链接。

## 2. 当前实现的概念模型

Codex 同时保留 V1 和 V2，不能混用两者语义：

| 版本 | 工具形态 | 主要工具 | 寻址 | 关键差异 |
|---|---|---|---|---|
| V1/legacy | `multi_agent` namespace | `spawn_agent`、`send_input`、`resume_agent`、`wait_agent`、`close_agent` | 通常为 thread/agent ID | `wait_agent` 按目标等最终状态；`send_input` 有 `interrupt`；显式 `close/resume` |
| V2 | 顶层 function tools | `spawn_agent`、`send_message`、`followup_task`、`wait_agent`、`list_agents`、`interrupt_agent` | 相对或 canonical task path，也可用 ID | Agent 可驻留并多轮复用；message 和 follow-up 分开；wait 等任意 mailbox activity |

工具 schema 是很有价值的“产品语义声明”，但必须以 handler/runtime 为准。V2 的完整 schema 和 description 位于 [`multi_agents_spec.rs#L100-L367`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L100-L367)。

### 2.1 Agent、Thread、Turn、Task、Message

- **Agent**：控制层的逻辑子代理身份，通常绑定一个 Codex thread。
- **Thread**：实际运行时和持久化的 conversation；一个 Agent 可接受多次 turn，因此 turn 完成不等于 Agent 退出。
- **Turn**：一次模型执行。`TurnInputSubmission::Started/Steered/NotSubmitted` 是提交/调度结果，不是模型处理完成或任务完成；相关类型的注释和实现见 [`turn_input.rs#L184-L246`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/turn_input.rs#L184-L246)。
- **Task**：V2 的 `task_name` 实际上是 Agent path 的新 segment，例如 `/root/reviewer`；`followup_task` 是同一 Agent 的新 turn，不是新 Agent。
- **Message**：`InterAgentCommunication`，包含 author、recipient、content、可选 encrypted content 和 `trigger_turn`；协议类型见 [`protocol.rs#L806-L910`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/protocol.rs#L806-L910)。

当前 `InterAgentCommunication.id` 是可选的，构造函数默认为 `None`；它不是 Pi 所需的强制全局 Message ID。运行时可用 turn/submission ID 做日志关联，但不能据此推导“该消息已被处理”。

## 3. 生命周期

### 3.1 创建与首次执行

1. 模型调用 V2 `spawn_agent(task_name, message, fork_turns, ...)`。
2. `AgentControl` 为调用者检查执行容量，分配 spawn slot/residency slot，建立 `SubAgentSource::ThreadSpawn`，计算 child path 和 metadata。
3. 通过 `ThreadManager` 创建独立 `CodexThread`，使用相同 `AgentControl`；可用 fresh context 或从父 thread 已提交历史 fork。
4. 持久化 parent-child edge，然后把首次输入投递到 child。实现顺序可见 [`control/spawn.rs#L620-L834`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L620-L834)。
5. `spawn_agent` 的成功结果主要是 task path/nickname（V2 默认可能隐藏 ID），并不等价于 child 已经完成首次 turn。

V2 的 fork 选项是：`none`、`all`、`last N`。fork 会筛选 history：保留 system/developer/user 和最终 assistant message，丢弃工具调用、reasoning、旧的 inter-agent communication、token 累计等；这说明“继承模型上下文”不等于复制整个运行态。筛选规则见 [`control/spawn.rs#L57-L108`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L57-L108)。

### 3.2 驻留和多轮复用

V2 把 Agent 身份、线程历史和运行时 residency 分开：完成/中断的 Agent 可以仍在 registry 中并接收 `send_message` 或 `followup_task`；资源紧张时 residency 机制可卸载 runtime，之后由父线程按已保存的 path/ID 惰性加载。V2 的 `interrupt_agent` 明确表示“保留 Agent，可继续接收消息和 follow-up”：[`multi_agents_spec.rs#L339-L367`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L339-L367)。

这正好满足 Pi 的“任务结束不等于 Agent 退出”；Pi 不应将 worker 的一次 `TaskCompleted` 当作 worker process/session 的终态。

### 3.3 状态机

Agent status 是从事件推导的最后状态：

- `PendingInit`
- `Running`：收到 `TurnStarted`
- `Interrupted`：当前 turn 被中断，但可继续工作
- `Completed(Option<final message>)`
- `Errored(error)`
- `Shutdown`
- `NotFound`

映射和终态判断在 [`agent/status.rs#L1-L31`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/status.rs#L1-L31)，协议 enum 在 [`protocol.rs#L1818-L1848`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/protocol.rs#L1818-L1848)。状态是 Agent 级的 last-known 状态，不是每个 Task/Message 的状态机。

## 4. 身份、寻址和拓扑

### 4.1 两种身份

- **稳定实际身份**：`ThreadId`，恢复后仍指向同一持久化 thread。
- **可读逻辑身份**：绝对 `AgentPath`，根为 `/root`，子代理如 `/root/tester/parser`。relative reference 按当前 caller path 解析，absolute reference 直接解析；合法名称只能是小写字母、数字和下划线。实现见 [`agent_path.rs#L1-L168`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/agent_path.rs#L1-L168)。

V2 handler 将 target path 解析成 thread ID，再检查 agent metadata 和加载 runtime；因此模型不会直接伪造接收方的 runtime 对象。author 则由当前 turn 的 `SessionSource` 生成，而非由模型参数提供。

### 4.2 父子关系和嵌套

SQLite `thread_spawn_edges(parent_thread_id, child_thread_id, status)` 持久化拓扑，并建有按 parent/status 查询的 index：[`0021_thread_spawn_edges.sql#L1-L8`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/state/migrations/0021_thread_spawn_edges.sql#L1-L8)。V2 子代理使用 `SubAgentSource::ThreadSpawn { parent_thread_id, depth, agent_path, ... }`：[`protocol.rs#L2844-L2870`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/protocol.rs#L2844-L2870)。

递归 spawn 在数据模型上成立，测试覆盖到三层树的关闭。不过需要特别注意：测试 `multi_agent_v2_spawn_agent_ignores_configured_max_depth` 明确证明 V2 会忽略 legacy 的 `agent_max_depth`：[`multi_agents_tests.rs#L2370-L2410`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_tests.rs#L2370-L2410)。因此“有 depth 字段”不代表 V2 有有效深度限制；Pi 应将最大深度作为 runtime 不可绕过的硬约束。

### 4.3 列出子代理

V2 `list_agents(path_prefix?)` 的 description 是列出当前 root thread tree 的 **live agents**。实现按 path 排序并返回 `agent_name + agent_status`：[`control.rs#L559-L617`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control.rs#L559-L617)。

所以它可满足“查看后代及状态”的基本需求，但不完整：

- 返回的是 live registry，不是所有历史 child；关闭 child 会消失。
- V2 结果通常隐藏 thread ID；没有 task ID、message 状态、cwd、模型、最后活动时间、进度摘要。
- API 可用 path prefix 过滤，但没有 Pi 需要的细粒度“仅直接子节点 + 分页 + stable snapshot”语义。

## 5. 通信与回执语义

### 5.1 投递模型

V2 共享一个消息提交路径，但只有 `trigger_turn` 不同：

| 工具 | mailbox 行为 | 是否唤醒目标 idle turn | 适用语义 |
|---|---|---|---|
| `send_message` | 入队 | 否 | 给正在执行或稍后处理的 mailbox 消息 |
| `followup_task` | 入队 | 是；目标运行中则在 message boundary/工具完成后处理 | 让 Agent 开始下一轮任务 |
| `interrupt_agent` | 中断当前 turn | 不创建消息 | 取消当前执行，Agent 保留 |

工具 handler 对应实现为 `QueueOnly`（`trigger_turn=false`）与 `TriggerTurn`（`trigger_turn=true`），成功后返回空文本的 `success=true`；[`message_tool.rs#L1-L25`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs#L1-L25)、[`message_tool.rs#L52-L144`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs#L52-L144)。工具 description 也明确区分两者：[`multi_agents_spec.rs#L181-L251`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L181-L251)。

mailbox 先由 `InputQueue` 保存；队列会优先识别 trigger-turn mail，普通 mailbox message 可等到目标下一次 turn。[`input_queue.rs#L126-L186`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/session/input_queue.rs#L126-L186)。调度器收到 communication 后，trigger-turn 或 outstanding durable sleep 才会尝试启动 turn：[`session/handlers.rs#L78-L100`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/session/handlers.rs#L78-L100)。

### 5.2 四个时刻必须分开

对 Pi 设计，Codex 的流程应拆成以下四个事实：

1. **Accepted/enqueued**：`AgentControl` 的 op 已提交给目标 session/input queue。
2. **Context-visible**：目标 turn 把 communication 作为模型输入；此时才由 session 记录到 model history。
3. **Handled**：模型实际生成了回应或执行了工具；Codex 没有一个与 Message 一一对应的通用 handled receipt。
4. **Completed**：目标 Agent 的 turn/Task 结束；完成通知可把最终状态发回 parent，但这不是每条 Message 的处理回执。

Codex 的通信记录函数会将消息转换为 model input、写入 rollout 并发出 response item，但这发生在目标处理上下文时，而不是独立的 durable inbox ACK：[`session/mod.rs#L3841-L3870`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/session/mod.rs#L3841-L3870)。因此 V2 tool 成功返回是“提交成功”，不是“消息已被读/处理”。

### 5.3 回答、回执和等待

- 没有标准 `reply_to`/correlation ID/question ID 的请求-回答协议；模型通常用另一条 `send_message` 发送回答。[未知/未证明] 未来可能由上层 prompt 约定，但不应作为运行时保证。
- `wait_agent` V2 只收 `timeout_ms`，监听任意 live agent 的 mailbox activity 或 steering；它不接 target，不返回消息内容或目标最终状态：[`wait.rs#L35-L176`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_v2/wait.rs#L35-L176)。
- V1 `wait_agent` 是另一套按目标等待 final status 的接口，不能把 V1 description 误套到 V2。
- V2 wait 有配置的最小/最大/default timeout，因此不会无限阻塞；但没有依赖图、死锁检测或“等待某个消息 ID”的能力。

## 6. 取消、关闭、父退出与恢复

### 6.1 中断 vs 关闭

- `interrupt_agent`：取消当前 turn，状态转为 `Interrupted`，Agent 仍可被发送消息和 follow-up。
- V1 `close_agent`：标记 edge 为 `Closed`，然后关闭目标和当前内存中可达的 live descendants。代码明确写的是“live descendants reached from the in-memory tree”：[`control/legacy.rs#L48-L117`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/legacy.rs#L48-L117)。
- app-server 的 idle unload 是按单个无订阅 thread 进行 shutdown/removal，并未在该路径显式遍历子树：[`thread_lifecycle.rs#L416-L464`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/app-server/src/request_processors/thread_lifecycle.rs#L416-L464)。
- server shutdown 会对 ThreadManager 当前跟踪的 threads 做 bounded concurrent shutdown，超时者仍保留，且该函数的输入是当前 map 而不是 graph store 全部后代：[`thread_manager.rs#L1289-L1333`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/thread_manager.rs#L1289-L1333)。

**结论**：显式 `close_agent` 的 live 子树级联是[代码确认]，三层树测试也是[代码确认]：[`control_tests.rs#L4274-L4359`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control_tests.rs#L4274-L4359)。但是“任意 parent 正常退出/异常崩溃都保证停止全部后代”是[未知/未证明]，不能作为 Pi 的安全生命周期保证；当前代码还存在显式关闭、单 thread unload、全进程 shutdown 三条不同路径。

### 6.2 持久化和恢复

- spawn edge 以 open/closed 状态保存，rollout/history 保存 thread 上下文。
- root 冷恢复时会恢复 V2 子代理的身份/path metadata，但不立即重新打开所有 child runtime；[`control/spawn.rs#L174-L245`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L174-L245)。
- parent 后续向 child 发 follow-up 时可按已保存身份惰性 load child；测试覆盖“cold root resume restores agent identity and role on followup”：[`multi_agent_resume.rs#L168-L235`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/tests/suite/multi_agent_resume.rs#L168-L235)。
- V2 的直接 `resume_agent` tool 不在当前 V2 surface；legacy resume 与 V2 root-driven lazy reload 是不同语义。
- graph 和 rollout 是持久化的，但没有一等 durable mailbox/delivery ledger。进程崩溃时，已写入 rollout 的 communication 与只在输入队列中的 communication 的恢复语义不同。[未知/未证明] 不能假定“入队但未处理的消息”必然 exactly-once 恢复。

## 7. 嵌套、并发和调度限制

- **递归嵌套**：[代码确认] child 使用同一个 AgentControl，可以继续 spawn child；`AgentPath` 可形成任意层级，测试覆盖三层关闭。
- **深度限制**：V2 不使用 legacy `agent_max_depth`，这是已由测试确认的危险差异；Pi 必须在 spawn admission 中硬拒绝超深度。
- **并发**：V2 有 `max_concurrent_threads_per_session`，并以 execution capacity/residency slot 控制可运行和驻留数量；spawn 代码先检查 capacity、保留 slot，再创建 thread：[`control/spawn.rs#L620-L698`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L620-L698)。
- **公平性**：[代码确认有限] 有 pending input/trigger mailbox 优先级和 bounded wait，但未看到面向 Pi 的 per-agent quota、加权公平调度或 mailbox starvation 证明。
- **并发冲突**：不同 Agent 共享同一进程和通常同一 workspace；Codex 的 Agent 控制并不提供文件锁、patch 合并或资源租约。Pi 需要额外的 workspace/文件冲突策略。

## 8. 身份和安全

### 8.1 已有保护

1. target 要经过 `AgentPath` 语法验证和 live/known-agent resolution；不能把任意字符串当作 thread 对象。
2. `author` 来自当前 session source；工具参数只有 target/message，不能直接声明任意 sender。
3. V2 `send_message`/`followup_task` 的 message schema 使用 encrypted content 标记；Python SDK 对不可信外部文本使用 `ExternalMessage`，避免把用户文本当作 developer/system 授权；官方说明见 [`api-reference.md#L283-L328`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/sdk/python/docs/api-reference.md#L283-L328)。
4. child 继承父的 environments/exec policy，并可通过 agent role、model、reasoning effort、service tier 做受控配置；spawn runtime 会统一准备这些 inheritance/config：[`control/spawn.rs#L620-L790`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L620-L790)。
5. V2 follow-up 禁止 target root；interrupt 禁止 root/self，减少模型意外自杀或反向调度。

### 8.2 不应过度解读的地方

- 这是同一 Codex 进程内的 thread，不是 OS/container 隔离。共享的进程、凭证管理、workspace 和潜在工具能力必须按同一安全域处理。
- V2 tool 的 `model`/`reasoning_effort` 暴露受 config 控制；`cwd` 不是 V2 `spawn_agent` 的模型参数。child cwd/权限应由 runtime role/config 决定，不应把模型声称的 cwd 当授权。
- 模型可按 absolute path 给同树 Agent 发消息；需要“只能父子通信”时，当前 path resolution 不能作为足够的授权边界。[代码确认] sibling/root messaging 有测试，但没有看到 Pi 所需的 capability token/ACL。
- prompt 中的 agent role/developer instructions 是上下文约束，不是权限边界。真正的权限必须在 tool server、sandbox 和 runtime admission 中再次验证。

## 9. 测试覆盖和缺口

### 9.1 已覆盖

[代码确认] 当前测试覆盖面很宽，包括：

- spawn 的 task name、path、relative target、fork `none/all/last N`、role/model/service tier 继承；
- send/follow-up 的成功、非法字段、root 限制，以及每次 follow-up 完成通知 parent；
- V2 wait 的 timeout clamp、已排队 mail、任意 mailbox 唤醒、不返回 completed content；
- list 的 completed/interrupted/closed 过滤；interrupt 的 path、unloaded target、root/self 拒绝；
- legacy close/resume、三层树关闭、关闭子树不被错误恢复；
- cold resume、evicted child lazy load、persisted edge、parent/child completion notification。

代表性测试入口：[`multi_agents_tests.rs#L975-L1030`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_tests.rs#L975-L1030)、[`multi_agents_tests.rs#L3357-L3630`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_tests.rs#L3357-L3630)、[`multi_agents_tests.rs#L4121-L4195`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_tests.rs#L4121-L4195)。

### 9.2 与 Pi 契约相关的缺口

1. 没有强制 Message ID、enqueue/visible/handled/completed 四阶段事件和幂等键。
2. 没有通用 semantic ACK；tool `success=true` 只代表提交路径成功。
3. V2 wait 不能按指定 Agent/Task 等待，也不返回 result/message 内容。
4. 没有 first-class question/reply、reply-to、取消原因、进度摘要和 Task 级状态。
5. 没有证明 parent 自然退出、panic、连接断开、spawn 与 shutdown race 时所有后代都一定停止。
6. 没有证明进程崩溃后 mailbox 中尚未进入 rollout 的消息 exactly-once 恢复。
7. V2 depth limit 明确未生效；这不是 Pi 可以接受的默认行为。
8. 共享 workspace 下没有冲突检测/文件锁/结果合并协议。

## 10. 与 Pi 需求的适配矩阵

以下以 `docs/requirements.md` 和 `docs/design.md` 的需求为准：

| Pi 需求 | Codex 当前能力 | 适配判断 |
|---|---|---|
| 稳定 Agent/Task/Message ID，显式寻址 | thread ID/path 稳定；message ID 可选且工具不返回 | **部分满足**；Pi 必须自有三类 ID |
| Agent 多轮复用，Task 完成不退出 | V2 resident thread、interrupt 后可 follow-up、lazy reload | **可借鉴/基本满足** |
| 双向消息、父/子/兄弟寻址 | path resolution 支持；同树可跨方向发消息 | **满足机制**，但需 Pi ACL |
| 三层嵌套 | 递归 spawn 和三层关闭测试 | **满足**；另加有效 depth hard limit |
| 每个 Agent 列出其子代理和状态 | `list_agents` 列 live root tree + status | **部分满足**；补 direct children、历史、ID、摘要 |
| 入队/进入上下文/处理/完成分层 | queue 和 rollout 可观察部分阶段；无统一 message ledger | **不满足** |
| 明确取消且 Agent 可复用 | interrupt；legacy close；关闭语义分裂 | **部分满足**；Pi 统一 cancel/stop/terminate |
| parent 正常/异常退出级联后代 | 显式 close 可级联 live descendants；普通退出未充分证明 | **不满足安全保证** |
| 可恢复、可处理 stale event | rollout/graph/lazy reload 有实现 | **部分满足**；补 durable inbox、epoch/fencing |
| 模型、reasoning、tool、cwd、trust 权限控制 | config/role/model/sandbox/exec policy；V2 无 cwd 参数，非进程隔离 | **部分满足**；Pi runtime ACL 必须强制 |
| 并发限制和公平调度 | capacity/residency/max concurrent；无完整公平性证明 | **部分满足** |
| 可观察生命周期、任务结果和回执 | Agent status/事件；缺 message/task ledger | **部分满足** |
| 测试嵌套、关闭、恢复、通信 | Codex 覆盖丰富 | **借鉴测试结构，补 Pi 契约测试** |

## 11. 对 Pi 的最小架构建议

### 11.1 不可省略的数据模型

建议把 Codex 的 `ThreadId + AgentPath + thread_spawn_edges` 扩展为：

```text
Agent {
  agent_id: AgentId,          // 永久身份
  parent_agent_id: Option<AgentId>,
  path: AgentPath,             // 可读寻址，需唯一约束
  lifecycle: AgentLifecycle,
  runtime_epoch: u64,          // 防 stale event
  policy_snapshot: Policy,
}
Task {
  task_id: TaskId,
  agent_id: AgentId,
  state: TaskState,
  cancellation: CancellationState,
  result_ref: Option<ResultRef>,
}
Message {
  message_id: MessageId,
  from: AgentId,
  to: AgentId,
  reply_to: Option<MessageId>,
  state: Enqueued|Visible|Processing|Handled|Completed|Failed|Cancelled,
  idempotency_key: String,
  payload_ref: ...,
}
```

每次状态变更写 durable event/outbox；发送者先得到 `message_id + Enqueued`，接收者上下文加载时得到 `Visible`，handler/model 消费时得到 `Processing/Handled`，只有明确业务完成才得到 `Completed`。不要用 tool-call ID、turn ID 或空 `success=true` 代替 Message ID。

### 11.2 生命周期和级联

- `Agent` 长寿命，`Task` 短寿命；Task completed 不自动 destroy Agent。
- parent 退出时先原子地将其后代标为 `Stopping`，禁止新的 spawn/delivery，再向 live runtimes 发 cancel，最后 bounded graceful shutdown，超时进入 `Terminated/Orphaned` 并由 supervisor 重试。
- 用 `parent_agent_id` 的 durable graph 做级联，而不是只遍历内存中的 live child map。
- 为每个 runtime 使用 `agent_id + runtime_epoch` fencing；旧 runtime 的 delayed completion/cancel 不能修改新 runtime。
- restart/resume 必须定义 orphan policy：默认 parent 退出即停止后代；只有显式 `resume` 才能恢复。

### 11.3 通信与等待 API

建议保留 Codex 的清晰区分：

```text
send_message(...)     -> EnqueuedReceipt(message_id)
start_task(...)       -> TaskStarted(task_id)
followup_task(...)    -> EnqueuedReceipt + optional task_id
interrupt_task(...)   -> PreviousState + CancelRequested
wait(agent_id, task_id?, message_id?, timeout) -> typed event/result
list_children(agent_id) -> stable snapshot with IDs, state, last_activity, summary
```

`wait` 必须显式目标和 predicate（例如 `task_completed`、`message_handled`）；可以支持 `wait_any`，但不能把它作为唯一语义。question/reply 使用 `reply_to` 和 correlation ID，超时、取消、失败都要可区分。

### 11.4 权限和资源

- child 默认继承但不能提升父权限；每次 tool 调用做 capability/ACL 校验。
- cwd 由 supervisor 绑定；模型只能请求受限 workspace，不能自行扩大 root。
- tool allowlist、网络、凭证、shell、写入范围按 Agent policy snapshot 固化并记录审计事件。
- 并发限制同时有全局、每 parent、每 Agent 深度、每 workspace 四层；公平队列和 backpressure 要有测试。
- 若使用同一 workspace，提供文件锁/变更集隔离/合并策略；不要依赖模型自律避免覆盖。

## 12. 建议采纳、拒绝与待验证项

### 应采纳

1. `Agent` 与 `Turn/Task` 分离，允许 resident multi-turn。
2. 稳定内部 ID + 可读绝对 path，relative reference 仅作为便利层。
3. mailbox 与 trigger-turn 分离；queue-only message 不强行打断工作。
4. parent-child edge 持久化，支持后代查询和显式级联。
5. status 由事件推导、bounded wait、capacity/residency 限制、冷恢复/lazy load。
6. fork context 的 `none/all/last N` 选择及敏感上下文过滤思想。

### 不应直接采纳

1. V2 空文本 `success=true` 作为消息回执。
2. 可选 Message ID、没有幂等/回执的 mailbox。
3. 只按 live in-memory descendants 的 close cascade。
4. V2 不按 target 的 `wait_agent` 作为唯一等待 API。
5. 把 path 解析、prompt role 或 encrypted schema 当作完整权限边界。
6. 默认共享进程/workspace 且没有 parent-exit/orphan 的明确策略。
7. V2 对 `agent_max_depth` 的实际忽略。

### 必须在 Pi 中补测/补规约

- parent 正常完成、取消、panic、runtime crash、连接断开后的完整 descendant tree；
- spawn 与 cascade stop、cancel 与 follow-up、resume 与 stale event 的竞态；
- enqueue 后进程崩溃的消息恢复、重复投递和 exactly-once/at-least-once 选择；
- sibling/absolute path 越权、权限降级不可逆、cwd/tool/network 边界；
- 3+ 层嵌套、并发上限、公平性、背压、workspace 冲突；
- 每个 Message/Task 的四阶段回执和 SDK/TUI 可观察性。

## 13. 许可证和复用注意

该仓库根许可证为 Apache License 2.0。Pi 应借鉴本文总结的公开架构思想；若复制 Codex 源码或实质代码片段，需要保留 Apache 版权/许可证与 NOTICE 要求，并记录修改。本文不复制 Codex 实现代码。

---

### 关键引用索引

- V2 tool schema：[`multi_agents_spec.rs#L100-L367`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L100-L367)
- V2 message submission：[`message_tool.rs#L1-L144`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs#L1-L144)
- Agent path：[`agent_path.rs#L1-L168`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/protocol/src/agent_path.rs#L1-L168)
- Agent status：[`status.rs#L1-L31`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/status.rs#L1-L31)
- Thread spawn/inheritance：[`control/spawn.rs#L620-L834`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/spawn.rs#L620-L834)
- Durable spawn graph：[`0021_thread_spawn_edges.sql#L1-L8`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/state/migrations/0021_thread_spawn_edges.sql#L1-L8)
- Close cascade：[`control/legacy.rs#L48-L117`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control/legacy.rs#L48-L117)
- Three-level shutdown tests：[`control_tests.rs#L4274-L4359`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/agent/control_tests.rs#L4274-L4359)
- Official SDK thread API：[`api.py#L135-L253`](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/sdk/python/src/openai_codex/api.py#L135-L253)
