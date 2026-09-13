# mjakl/pi-subagent 独立研究报告

> 研究对象：`mjakl/pi-subagent`；仅检查了仓库源码、测试、README 与包元数据，未安装依赖、未运行下载代码或测试。证据均固定到 commit `8e1b40b51440804246e312ef2a27a6399ded3186`。
>
> 标签：**confirmed-by-code** = 源码直接证明；**documented-only** = 只有文档声称；**hypothesis** = 基于代码结构的推断，尚未由该仓库测试证明；**unknown/not-found** = 在检查范围内没有发现证据，不等同于数学意义上的不存在。

## 执行摘要

1. **confirmed-by-code：这是 Pi 子进程委托器，不是长期 Agent 编排核心。** 扩展注册一个 `subagent` 工具，最多 8 个调用、并发上限 4；每个调用启动独立的 `pi` RPC 子进程，通过 stdin/stdout JSONL 传递一次 prompt 和结果。它没有独立的 Agent/Task/Message 注册表、收件箱或持久路由日志。
2. **confirmed-by-code：named session 能提供有限的多轮上下文延续，但稳定身份实际上是 Pi session。** ID 由 `pi-subagent/v1 + parentSessionId + effectiveCwd + agentName + sessionHandle` 的 SHA-256 前 16 位派生；同一 named session 串行复用，新的调用得到新的 prompt。ephemeral 调用没有保留身份。
3. **confirmed-by-code + hypothesis：进程级取消/看门狗做得不错，但不满足“父退出则所有后代退出”。** 当前父工具的 `AbortSignal`、超时和 Unix process-group/Windows `taskkill` 能终止一次运行，并有直接后代测试；但 `session_shutdown` 只删除输出临时目录，没有维护子树或清理所有运行实例。每个 nested runner 又会创建自己的 detached process group，因此嵌套孙进程可能脱离上层清理（hypothesis，需故障注入验证）。

## 版本、来源与许可

- 默认分支：`main`（GitHub 仓库 API）；提交：`8e1b40b51440804246e312ef2a27a6399ded3186`，提交时间 `2026-09-08T17:25:19Z`，合并提交主题为 `Add finite runtime guidance to subagent prompts`。来源元数据：[commit API](https://api.github.com/repos/mjakl/pi-subagent/commits/8e1b40b51440804246e312ef2a27a6399ded3186)。
- 包名/版本：`@mjakl/pi-subagent` `3.0.3`；Pi peer/dev 依赖要求 `>=0.80.5`，扩展入口为 `index.ts`：[package.json](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/package.json#L1-L55)。
- 许可：包元数据为 MIT，仓库 `LICENSE` 亦为 MIT，版权声明为 Michael Jakl 2026：[LICENSE](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/LICENSE#L1-L21)。
- 本次运行的 Pi 元数据（只输出非秘密字段）：`PI_PROVIDER=openai-codex`、`PI_MODEL=gpt-5.6-luna`、`PI_REASONING_LEVEL=high`。

## 架构与 Pi SDK/RPC/进程集成

### 结构

**confirmed-by-code：** `index.ts` 是 Pi 扩展入口，注册深度/循环 CLI flags 与 `subagent` 工具；默认 `MAX_CALLS=8`、`MAX_CONCURRENCY=4`。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L53-L126)

`runner.ts` 不通过一个长期调度 daemon 或自定义 Agent SDK 会话来执行，而是读取已安装 Pi 包的 `exports["./rpc-entry"]`，在 Node 下以 `process.execPath + rpc-entry` 启动子进程。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L78-L103) 子进程使用 `stdio: ["pipe","pipe","pipe"]`，初始输入只有 `{type:"prompt", message: prompt}`；stdout JSONL 由 `runner-events.js` 解析。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L470-L509)

**documented-only / confirmed-by-code 边界：** README 说子进程没有共享内存/状态、拥有自己的模型/工具循环；代码确实通过 OS 进程和 RPC 实现了这一点，但没有实现独立的消息总线或核心服务。[README](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/README.md#L193-L203)

### 身份、轮次与上下文

- **Agent ID：** **unknown/not-found。** `SubagentSessionDetails` 只有 `handle/id/name/cwd/created/initialContextApplied`；`SingleResult` 没有 `agentId` 或 `taskId`，调用标识主要是 `callIndex`、agent name 和可选 session。[types.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/types.ts#L14-L63)
- **稳定 session ID：confirmed-by-code。** `SESSION_ID_NAMESPACE="pi-subagent/v1"`、`SESSION_ID_PREFIX="subagent."`，`deriveSessionId()` 将父 session、规范化 cwd、agent name 和 handle 纳入 hash；随后传给 Pi `--session-id`。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L523-L565)
- **多轮复用：confirmed-by-code。** 通过 `SessionManager.list()` 判断 session 是否已有；新 session 可用 `--fork` 加父快照并指定 `--session-id/--name`，已有 session 只使用 `--session-id`。已有 session 会忽略本轮 `initialContext`。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L595-L619)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L216-L277)
- **ephemeral 与 retained interactive 的区别：confirmed-by-code。** 无 `session` 时传 `--no-session`；`agent_settled` 后等待短暂 grace period，再终止子进程。named session 则等待最多 30 秒，让 Pi 写完 session 文件。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L744-L778)
- 父快照是当前 header 加 branch JSONL，复制到权限为 `0600` 的临时文件，并仅重写 session header 的 cwd；这适合“启动时克隆”，不等于双向上下文同步。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L617-L619)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L113-L145)

## 生命周期、崩溃与清理

- **正常单次退出：confirmed-by-code。** 运行成功需要 Pi 事件中的 `agent_end`、非空最终 assistant 文本，并通常等待 `agent_settled`；`agent_settled` 明确不同于低层 `agent_end`。[runner-events.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-events.js#L190-L239)；[types.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/types.ts#L98-L188)
- **工具失败不一定等于任务失败：confirmed-by-code。** 代码把 `tool_execution_end` 的错误与相同的 assistant `errorMessage` 关联，保留最终自然语言结果；还专门回归 `turn_end/agent_end` 的非零工具退出。[runner-events.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-events.js#L174-L232)；[test/runner-events.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner-events.test.mjs#L38-L63)
- **取消/看门狗：confirmed-by-code。** `AbortSignal`、独立 inactivity timeout 和 absolute wall-clock timeout 都能触发 `SIGTERM`，Unix 500ms 后升级 `SIGKILL`；Windows 使用 `taskkill /T /F`。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L595-L644)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L663-L690)
- **直接进程后代：confirmed-by-code/test。** 测试让 child 另起一个普通 Node 子进程，验证 inactivity timeout 后 descendant 没有留下 marker。[test/runner.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner.test.mjs#L1184-L1233)
- **父正常退出/崩溃/SIGKILL 的整树清理：confirmed-by-code 未发现专用清理机制；实际跨平台结果为 unknown/not-found。** `session_shutdown` handler 只清理输出 artifact 目录，没有按 parent-child 关系登记、停止或确认后代。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L719-L742) 源码没有树 registry、父存活 lease、退出确认协议或 crash recovery cleaner。由于每次 `runAgent()` 以 `detached: !isWindows` 启动自己的 process group，嵌套 runner 还可能建立另一个 group；“上层 group kill 是否覆盖 detached 的孙 runner”是 **hypothesis**，该仓库没有验证。不能把已有“超时杀直接 descendant”测试扩大为“任意父退出杀所有后代”。
- **孤儿：unknown/not-found。** 没有 orphan 扫描、PID 持久记录、启动代次登记或跨重启清理；named session lock 变 stale 后只是提示用户检查并手工删除 lock。[session-lock.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/session-lock.ts#L71-L78)

## 双向通信、通知、队列与状态

- **初始 parent→child：confirmed-by-code。** 只有启动时的 stdin `prompt` 命令；运行中 stdin 还可能收到 UI dialog 的自动取消响应、`get_state` 查询，但没有业务消息发送 API。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L496-L509)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L714-L741)
- **child→parent：confirmed-by-code。** stdout 事件、partial `onUpdate` 和最终 summary 返回给当前工具调用；不是可按 Agent ID 读取的 mailbox。`onUpdate` 的 heartbeat 只有 `done/running` 数量及当前结果。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L967-L1012)
- **消息/问题/回复/确认：unknown/not-found。** 在源码、README 和测试中未发现 `agent_send/read/list/status`、inbox、message ID、question/reply、reply correlation、业务 ACK 或消费游标。README 的 `message` 命中主要是 Pi 消息事件/消息正文，不是插件消息协议。不存在证据证明支持异步问题等待或父在子运行时追加指令。
- **receipt 与 consumption：confirmed-by-code 可区分但不完整。** `response(command="prompt",success=true)` 只设 `rpcPromptAccepted`；只有 `get_state.isStreaming=false` 才会推断“handled without agent”。没有“进入模型上下文”“被模型处理”“业务响应”的端到端确认。[runner-events.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-events.js#L214-L239)
- **队列/backpressure：partial。** 有调用数量 8、并发 4、stdout JSON 单行 25 MiB、assistant capture 5 MiB 和摘要 50KB/2000 行的边界；没有消息队列容量、通知丢失重放、消费者背压或 exactly-once 语义。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L53-L54)；[runner-events.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-events.js#L8-L9)；[README](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/README.md#L413-L417)

## 嵌套、并行与子 Agent 观察

- **并行：confirmed-by-code。** 同一次工具调用用 `mapConcurrent` 以最多 4 个 worker 执行，结果按调用 index 收集；named session 重复或锁冲突会拒绝，而不是并发复用同一 Pi session。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L884-L940)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L852-L878)
- **三层委托：partial confirmed-by-code。** 子进程继承 `PI_SUBAGENT_DEPTH`、`PI_SUBAGENT_MAX_DEPTH`、`PI_SUBAGENT_STACK`、`PI_SUBAGENT_PREVENT_CYCLES`；默认 depth 为 3，depth 0、1、2 可继续委托，depth 3 不可委托。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L240-L389)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L495-L509) 这支持调用嵌套，不支持跨层可观察协作。
- 循环保护按 **agent name** 比较祖先栈，不按稳定 Agent ID、任务 ID 或实际图边；因此它是防止名字递归的 guard，不是通用图一致性协议。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L857-L881)
- **每个 Agent 查询自己创建的全部 children：unknown/not-found。** `SessionManager.list()` 只用于判断某个派生 Pi session 是否已经存在；没有 parentAgentId、child registry、递归列表、退出后保留的 child record 或分页 status API。测试也只覆盖 session lock、路径、schema、调用结果，没有三层 child discovery 测试。

## 恢复、reload、fork、迟到事件

- **named session 延续：confirmed-by-code。** 依赖 Pi 原生 session 文件，且通过 lock directory + owner token + 30 秒 heartbeat 防止同一 session 的并发调用；stale lock 不会自动删除。[session-lock.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/session-lock.ts#L1-L18)；[session-lock.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/session-lock.ts#L119-L211)
- **崩溃中的任务恢复：unknown/not-found。** 没有自己的 append-only event log、task journal、执行代次、未完成任务状态或“恢复但不自动重放副作用”的 API。Pi session 文件的存在不能证明最后一轮完成。
- **fork/parent snapshot：confirmed-by-code，但仅为启动上下文。** 新 session 可 fork 当前 parent JSONL；临时 snapshot 与 prompt 在 finally 中清理。已有 named session 不重新 fork。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L216-L277)
- **迟到事件：partial confirmed-by-code。** 超时后先记录 process error，移除 stdout/stderr listener，late provider error 不覆盖看门狗原因；事件保留只存在当前内存 result，非持久事件日志。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L610-L660)；[test/runner.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner.test.mjs#L1033-L1087)

## 模型、thinking、cwd、工具、上下文与信任

- **模型优先级：confirmed-by-code。** per-call `model` > agent frontmatter `model` > parent 当前 `{provider,id}` > 启动参数 fallback；实际 child assistant message 的 `model` 也会记录。实现将父 provider/id 拼成一个 `--model provider/id`，测试明确覆盖 provider-prefixed ID 的解析。[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L191-L214)；[test/runner.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner.test.mjs#L504-L551)
- **thinking/tools：confirmed-by-code。** agent frontmatter 可指定 `thinking`、`tools`、`noTools`；否则继承解析出的 parent CLI fallback。`noTools` 优先于 allowlist。[agents.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/agents.ts#L15-L31)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L254-L277)
- **cwd：confirmed-by-code。** per-call cwd 必须是目录并用 `realpath` 规范化；父与 child cwd 相同才继承临时项目 approval。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L396-L413)；[runner-cli.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-cli.js#L37-L42)
- **上下文：confirmed-by-code。** 默认 `initialContext="empty"`；`parent` 是显式复制 parent snapshot，不是默认全对话继承。[contract.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/contract.ts#L40-L75)
- **信任与扩展：confirmed-by-code。** project agents 只有在 project trust store 或显式 `--approve` 时加入；project agent 可覆盖 user agent 同名配置。child 可继承 extensions、skills、theme 等相关 CLI 参数，并以 `PI_OFFLINE=1` 启动。[index.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L245-L282)；[agents.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/agents.ts#L286-L323)
- **凭证风险：confirmed-by-code。** CLI 解析器将 `--api-key` 等参数放入 `alwaysProxy`，child spawn 又展开父环境；本报告不打印任何值。不能将“没有把 capability 写入 prompt”误认为凭证隔离。[runner-cli.js](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-cli.js#L174-L190)；[runner.ts](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L495-L509)
- **安全边界：documented-only/confirmed-by-code。** allowlist 只是传给 Pi 的工具选择；若允许 `bash`，不能称为 filesystem sandbox。README 也说明 project agent 按 user agent 执行。[README](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/README.md#L83-L92) 工具白名单可借鉴为 UX/资源限制，不可借鉴为安全隔离保证。

## 测试与实际覆盖

仓库有 10 个测试文件、98 个 `test(...)` 声明；`package.json` 的脚本是 `node --test` 和 `tsc --noEmit`，本研究未执行它们。覆盖强项是：

- runner 语义完成/abort/provider error、RPC stdin、model 参数、settlement、inactivity/wall timeout、Windows taskkill 错误、Unix 直接 descendant、输出截断；[test/runner.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner.test.mjs#L102-L1380)
- 事件去重、5 MiB capture 上限、tool-error attribution、late error 原因保留；[test/runner-events.test.mjs](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner-events.test.mjs#L64-L366)
- agent discovery/trust、schema、session lock/path、summary rendering。

**unknown/not-found 的关键覆盖空白：** 没有父正常退出、父 crash、父 SIGKILL、嵌套 detached 孙进程、孤儿回收、三层实际 delegation、child→parent 业务消息、问题/回复/取消协议、队列重放/backpressure、reload/fork 分支权限、崩溃恢复、跨进程 child registry 或每 Agent child 查询测试。因此不能从“98 个测试”推导出产品要求已满足。

## 与 OUR scope 的能力适配矩阵

| OUR 要求 | 结论 | 依据/说明 |
|---|---|---|
| 独立项目、无 Orca 依赖 | **较好（confirmed-by-code；Orca unknown/not-found）** | 仅见 Pi 包与 Node 进程集成；但它是 Pi extension，不是通用独立 daemon。 |
| 显式稳定 Agent/Task/Message ID | **不适配** | named Pi session ID 可复用，缺独立 Agent/Task/Message ID。 |
| 父退出时所有后代退出，所有层级 | **不适配** | 无生命周期树/lease/crash cleaner；现有 kill 只覆盖一次 runner 的直接 process group。 |
| 任务完成不等于 Agent exit | **部分适配** | named session 在 `agent_settled` 后仍保留；但没有插件自己的 Agent 状态机。 |
| 同一 Agent 多轮独立上下文 | **部分适配** | named session 续用原生上下文；ephemeral 是一次性，且无结构化 Task ID。 |
| 双向定向消息、固定收件箱、通知 | **不适配** | 只有初始 prompt、RPC stdout 和工具调用期间的更新；无 mailbox/addressing。 |
| 三层嵌套 | **调用深度部分适配** | depth/cycle guard 可允许嵌套委托；没有跨层通信或 child registry。 |
| 每个 Agent 查询自己创建的全部 children/status | **不适配** | 未发现 parent-child 查询 API 或保留记录。 |
| 区分 accepted/delivered/processed/completed | **部分适配** | 有 RPC accepted、agent_end、agent_settled、process error；没有消息消费阶段。 |
| 取消某轮、保留 Agent、显式关闭 | **部分适配** | 有 AbortSignal/timeout；无任务取消协议、Agent close 或保留树控制。 |
| 崩溃恢复/不自动重放副作用 | **不适配/unknown** | native session 延续存在，插件级恢复日志与未完成任务语义不存在。 |
| 并发/输出限制 | **可采纳** | 8 calls、4 concurrency、timeout、capture/output bounds 是明确且可测试的简单机制。 |
| 工具策略、模型/thinking/cwd 快照 | **可采纳但需审慎** | frontmatter/CLI 继承、realpath、trust gating 有实证；凭证和 allowlist 语义不能照搬为安全隔离。 |

## 具体设计取舍

### 建议吸收

1. **使用 Pi 正式 RPC entry，不解析 PTY。** stdin JSONL + stdout 事件比终端屏幕解析可靠；child process 是故障边界。OUR 仍应在其上增加核心路由和持久记录。
2. **分开 `accepted`、低层 run end、settled、process exit。** `agent_end`/`agent_settled` 的区分和“final text 不一定代表 process success”的归一化值得采用。
3. **稳定身份的派生输入要完整。** 父协作树/根 session、规范化 cwd、角色/名称、用户 handle 都应参与；但 OUR 要把此 ID 明确建模为 Agent ID，并另发 Task ID 与 Message ID。
4. **named session 串行 lock、创建态可见、已有 session 忽略 initial context。** 这可减少同一上下文的并发破坏；lock 只能保护 session 文件，不能替代生命周期树。
5. **有限并发、有限输出、inactivity 与绝对超时分离。** 这是低复杂度的资源保护；超时结果应保留“中断/未知”，不伪造成完成。
6. **空上下文优先，parent snapshot 仅显式 opt-in。** 这避免把父权限、工具历史和 prompt 隐式复制给 child。

### 建议拒绝或重做

1. **不要把 session handle 当 Agent ID。** session 是上下文存储定位；稳定 Agent 身份必须独立于进程、轮次和 Pi session 文件。
2. **不要把当前工具调用的 `onUpdate` 当异步消息系统。** OUR 需要固定收件箱、持久 Message ID、游标、通知丢失可补读，以及明确的 receipt 阶段；不承诺 exactly-once。
3. **不要仅依靠 detached process group 证明树清理。** 核心应记录 parent edge、运行代次和受控 worker，父进入关闭后原子禁止新后代，再逐个确认退出；根核心 crash/SIGKILL 需要独立 watchdog 或 OS 级清理策略。
4. **不要复制全部 CLI 参数/凭证继承。** 对模型、thinking、cwd、工具策略制作显式派发快照；凭证继续留在 Pi 鉴权边界，不将 `--api-key` 等敏感参数无差别传播。
5. **不要为三层验收引入完整工作流平台。** 只做单核心、显式树关系、简单任务状态、消息日志和有限 child query；问题/回复应是异步记录，不占住一个无限等待的 RPC 工具栈。

## 未解决问题

- Pi 在 parent 正常关闭、SIGKILL、session reload、fork 时，正式可用的生命周期钩子和 RPC 事件是什么？是否能可靠绑定跨层 worker？
- Pi session 写入的持久边界、并发 lock 与损坏尾记录如何观测？native session 是否能安全标注“任务未完成”？
- 运行中如何把定向消息注入 child 的下一安全上下文边界，而不改变当前 prompt 的顺序或误投到另一个轮次？
- `agent_settled` 后的空闲 child 是否仍可接收通知；若能接收，如何不让一次任务完成自动终结它？
- Windows、macOS、Linux 对进程组、detached child、强杀和孙进程的实际差异是什么？需要故障注入而不是文档推断。
- child 创建孙 Agent 时，授权应由核心依据可信连接身份提供，而不是让模型填写 `fromAgentId`；Pi extension 继承和项目 trust 的最小安全配置是什么？

## 最强的 8 条源码引用

1. 进程入口/RPC spawn：[runner.ts L78-L103](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L78-L103)
2. session ID 派生与创建/复用：[index.ts L523-L619](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L523-L619)
3. 子进程参数、模型、上下文与工具：[runner.ts L216-L277](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L216-L277)
4. process group、SIGTERM/SIGKILL、Windows tree kill：[runner.ts L595-L644](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner.ts#L595-L644)
5. settlement/accepted/idle 事件语义：[runner-events.js L190-L239](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/runner-events.js#L190-L239)
6. 父 shutdown 仅清理输出 artifact：[index.ts L719-L742](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L719-L742)
7. 直接 descendant 清理测试：[test/runner.test.mjs L1184-L1233](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/test/runner.test.mjs#L1184-L1233)
8. named session/cycle/depth 的 documented contract：[README L326-L385](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/README.md#L326-L385)

## 代码复用与许可义务

概念层（RPC 子进程、session ID 输入、有限并发、settlement 分层、超时分类）可独立重新设计，不产生代码复制义务。若复制或改编该仓库的实质代码/文本，需遵守 MIT：保留版权与许可声明，并接受其“AS IS”免责声明；仅引用架构思想不等于复制代码。OUR 不应 cargo-cult 其 session handle、当前工具回调或 process-group 清理来宣称满足长期协作与父子级联不变量。
