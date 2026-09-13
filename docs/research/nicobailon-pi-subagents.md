# `nicobailon/pi-subagents` 源码研究报告

> 研究对象：`nicobailon/pi-subagents`，默认分支 `main`，固定检查点 `ffcc7cfc50a30cd3719246152964c9e002c11e41`（短 SHA `ffcc7cf`）。
> 研究日期：2026-09-13。版本：`0.67.0`。许可证：MIT（版权声明为 Nico Bailon，2026）。源码在 `.local/research/nicobailon-source` 的浅克隆中核对；以下 GitHub 链接全部固定到上述 commit。

## 1. 结论摘要

`pi-subagents` 是一个 Pi 扩展/工作流执行器，不是“稳定 Agent + 多轮收件箱”的现成实现。它覆盖一次性 delegation、chain/parallel/workflow、后台运行、事件观测、模型/工具解析、嵌套控制和显式恢复；但它的核心身份仍是 **run/step/session**，而不是需求中的长期 `Agent ID`、独立 `Task ID` 和固定 inbox。

对本项目最关键的结论是：**不能直接采用其现有生命周期语义**。前台 detached child 被设计为在父 Pi **session shutdown** 时继续运行；但它是 in-process child，不能在承载它的 OS 进程退出后继续运行。相关测试明确断言 parent session teardown 后不应 abort detached child；这保留了与需求“父 Agent 退出时全部后代必须退出”的 session-level 生命周期冲突，但不证明它能跨父进程退出或 `SIGKILL` 存活。后台 runner 有 stale-run 修复和显式 stop/timeout 的嵌套传播；在本次检查的代码和测试中，未找到父进程异常死亡后由独立监督者可靠关闭整棵后代树的证据。

建议：借用其 SDK child-session 工厂、文件事件协议的边界校验、模型/工具 launch contract、嵌套树投影和进程树证明；不要把其 executor、supervisor intercom 或 detached runner 当作本项目的生命周期/消息核心。若作为实现参考，先补一个独立的 Agent registry + 单写入路由核心，并以 worker 连接断开或外部 watcher 作为父退出的权威信号。

## 2. 对照基准：本项目需求

本项目需求要求：

- 稳定 Agent 身份与每轮 Task 身份分离；同一 Agent 完成一轮后仍可复用；
- 每个 Agent 有固定收件箱，按 ID 定向收发，读取/通知不隐式删除或确认；
- `accepted`、`delivered`、`responded`、完成是不同事实；
- 主 Agent → 子 Agent → 孙 Agent 首版必须验证三层；
- 每层可查自己创建的完整后代树；
- 父 Agent 正常退出、显式关闭、异常退出都级联停止后代，但保留历史；
- 崩溃后显式恢复，不自动重放副作用任务；恢复必须挂在仍存活的父 Agent 下；
- 工具白名单、cwd 和 Pi 鉴权不被误称为 OS 沙箱。

因此，本报告把“能控制一次 run”与“满足长期 Agent 生命周期”严格分开。

## 3. 实际架构

### 3.1 两条执行路径

1. **Foreground**：父 Pi 进程内调用 `createAgentSession`，创建 in-process `AgentSession`。`runSync` 为每个 attempt 创建一个 `ChildSession`，订阅其事件，驱动 `prompt/steer/followUp/abort`，结束后 dispose。
2. **Background**：扩展通过 `spawnRunner` 启动 detached 的 `subagent-runner.ts`。runner 自己再通过同一个 `ChildSessionFactory` 在 runner 进程内创建 child session。runner 将 child Pi 事件写入 `events.jsonl`、transcript 和每步输出日志。

后台运行状态主要由 `status.json`、`events.jsonl`、结果 JSON、session 文件和日志组成；父进程通过 watcher、轮询、通知和 stale reconciliation 观察它们，而不是直接共享 child 的内存。

扩展在 `session_start` 建立/恢复当前 Pi runtime、状态和通知；在 `session_shutdown` 清理 runtime、调用 `disposeChildSessions()` 并 flush。这个生命周期 hook 是扩展自身清理机制，不是一个独立于父进程的树监督服务。

### 3.2 `ChildSession` 与模型 runtime

`src/runs/shared/child-session.ts` 明确说明：foreground child 属于父进程，background child 属于 detached runner；同一 factory 在一个进程内共享一个 `ModelRuntime`。`ChildSession` 有 `sessionId`、可选 `sessionFile`、消息列表、`prompt`、控制方法及 `dispose`，并有 `detached`/`shutDown` 标志。

这对短期执行很合适，但 `ChildSession` 本身不是长期 Agent 资源：普通任务结束后会 dispose；所谓延续主要依赖保存的 Pi session file、retained child 或新的 revival run。在本次检查范围内未找到一个独立、稳定、可复用的 Agent registry，把 Agent 身份、所有轮次、固定收件箱和执行代次作为一等实体管理。

### 3.3 组合与嵌套

executor 支持 single、chain、parallel、workflow script、dynamic fanout、retained resume 和 nested run。child 是否可以继续调用 `subagent` 取决于显式工具授权/`allowNestedSubagents`；`subagent_supervisor` 还要求 fanout authorization。嵌套事件通过带 `rootRunId`、`parentRunId`、`parentStepIndex`、`depth`、路径和 capability token 的 route 投影为树。

源码常量为 `MAX_DEPTH = 3`、`MAX_CHILDREN = 16`、`MAX_STEPS = 12`。这些是执行树的上限；但 depth 是 run tree 的限制，不等于本项目所需的三层长期 Agent 资源、三层 inbox 和关闭竞态验证。

## 4. 消息、控制与 intercom

### 4.1 事件和状态消息

child event 由代码订阅并写入 bounded JSON/JSONL；`message_update` 会去掉 partial message 后再投影，streaming snapshot 也刻意删除无界 `messages`。这对观测和防止单条事件过大有利。

但事件日志是执行观测，不是通用 Agent inbox。在本次检查范围内未找到一个面向每个稳定 Agent 的固定收件箱、游标、消息唯一 ID/去重和独立确认状态模型。`status`/`events` 中的 run/step 关联不能替代稳定 Agent 消息地址。

### 4.2 steering 与 supervisor channel

普通活跃 run 支持 `interrupt`、`stop`、`timeout`、`steer`、`followUp`。文档对回执有清楚区分：`delivered` 代表适配层接受/消费到指定阶段，不代表模型理解或遵守；follow-up 的 live acknowledgment 也只是队列接受。这个语义可直接借鉴。

native supervisor channel 是 supervisor/child 的请求-回复桥：child 使用 `contact_supervisor`，父侧使用 `subagent_supervisor({ action: "reply", replyTo, message })`。请求/回复落在按 run、agent、child index 组织的目录，并以 capability/目标校验。A→B→C 时，C 的请求属于 B，B 再回答 C；A 的回复不替代 B 的回复。这显示了其方向性和作用域。

但是在本次检查范围内，它没有呈现为需求中的通用双向固定 inbox：

- channel 主要服务“child 向 supervisor 提问/进度”和 supervisor reply；
- 目标含 run/child index/channel 语义，不是稳定 Agent ID + Task ID + Message ID；
- supervisor 请求等待与 workflow detach/paused 紧密耦合；
- `pi.events` 仅进程内可见，跨进程依赖文件 artifacts 或 intercom；
- 文档明确指出外部 intercom target 在完成后可能失效。

因此可以采用其 `accepted`/ack/late reply/target validation 的思想，但不应复用为本项目的消息核心。

## 5. 生命周期与清理：决定性差距

### 5.1 已实现的正常控制

runner 的 `interruptRunner`、`stopRunner`、`timeoutRunner` 会把当前 run 写成 paused/stopped/timed out，并遍历 nested descendants，通过 control inbox 发送 `ancestor-interrupt`、`ancestor-stop` 或 `ancestor-timeout`；同时控制 active children。这覆盖了**代码仍在运行且控制路径仍可执行**的情况。

前台 attached child 的 abort/dispose 顺序、shutdown handler 有界等待和“报告结果前等待 shutdown 工作结束”都有测试覆盖。父 session shutdown 对 attached child 也会报告明确的 stopped 原因。

### 5.2 与需求相反的 detached 语义

`detachForeground` 在发布 receipt 被接受后把 child 标记为 detached；`ChildSessionFactory.dispose()` 的契约是“abort and dispose every live attached child; detached children keep running and hold the shared runtime”。扩展 shutdown 只调用这个 dispose，因此 detached child 会被故意留下。

集成测试 `in-process-child.test.ts` 明确验证：这个 in-process detached child 在同一承载进程内调用 `disposeChildSessions()`（模拟 parent session teardown）后仍未 abort，并继续运行到 terminal result。该测试证明的是 session teardown 语义，不是 OS 进程退出或 `SIGKILL` 后仍可运行；in-process child 无法脱离承载进程继续执行。这个 session-level 语义直接违反本项目已经确认的父退出级联要求。任务完成/空闲与 Agent 退出的区别在需求中也是明确的，故不能用“child 最终会完成”来抵消这个差距。

### 5.3 后台进程树不是完整父退出监督

后台 runner 使用 `detached: true`（POSIX 独立 process group），显式终止时先向 group 发 SIGTERM，等待，再 SIGKILL 并验证。`owned-process-tree.ts` 还检查已知脱离 process group 的直接 descendants；若它们仍活着，结果是 `state: "unknown"`，不会伪造 observed。

这能防止显式 stop 错报成功，但不能据此证明满足“父崩溃仍关闭所有后代”：

- 若 runner 自己异常退出，运行在其内存中的 nested stop/timeout 代码不会有机会执行；
- stale reconciler 主要把死亡/陈旧 run 修复为 failed，并写结果/事件；在本次检查中未找到它作为独立、持续树 supervisor 的证据；
- 进程树测试验证 TERM-resistant group 会被杀，也验证脱离 group 的 descendant 存活时必须返回 unknown；这些测试不覆盖主父 Pi 进程实际退出或 `SIGKILL` 后的整树闭环，不能从中推断 detached foreground child 能跨 OS 进程死亡继续运行；
- 任意 child 的 `bash`/外部服务并非天然归属于该 process group，项目自身文档也承认工具白名单不是 OS sandbox。

结论：显式 stop/timeout 的清理能力为“部分可复用”；父正常退出、reload、异常退出的严格级联为“不满足”。

## 6. 恢复、持久化与安全

### 6.1 恢复

`stale-run-reconciler` 能检查 PID（把 `EPERM` 视为 unknown 而非 dead），读取结果文件，将 running/pending step 修复为 terminal，并写 `subagent.run.repaired_stale`。没有 session ID 的 sessionless stale run 可只修 status、不写无索引结果。runner stderr 也会加入诊断。

`async-resume` 能解析 live/revive target，校验 run/result 路径、session file、当前 session ownership、保存的 model/thinking/capability ceiling、launch contract、worktree 和 lease；停止状态明确不可恢复，恢复通常是从 persisted session file 启动一个新 run。嵌套 resume 还校验 root、source run、agent、trusted session roots 和 extension bindings。

这些提供了“显式恢复且不伪造完成”的机制。但它恢复的是 run/child session，不是 stable Agent identity；在本次检查中未找到它为新执行代次建立本项目所需父存活关系的机制，也未找到根核心崩溃后确保所有仍活着后代先被关闭的证据。

### 6.2 安全与权限

优点：nested route 要求安全 ID、route 文件元数据匹配、event/control 路径位于受控 root、目录以 `0700` 创建；control request/result 检查 root/token、大小、ID、action 和路径。模型/工具/extension 会解析出 launch contract、capability ceiling 和实际 model/thinking，避免让模型自己填写任意身份。

限制：

- 工具 allowlist 不是 OS 隔离；`bash` 仍可能改文件或脱管进程；
- cwd、PATH、可执行文件、凭证和外部命令信任仍由 operator/extension 负责；
- capability token 是内部 route 授权材料，不等同于本项目所要求的“模型不可伪造且由可信 runtime 提供调用者身份”；
- 本次检查未验证文件 IPC 的单写入/崩溃原子性边界，不能仅凭 JSON 文件存在断言 exactly-once。

## 7. 模型与上下文继承

这是本项目较适合直接借鉴的部分：

- 文档区分 `fresh` 与 `fork`，明确 fork 无可用父 session 时隐式偏好可回退到 fresh，而显式 fork 严格失败；
- `inherit` 在父进程每次 launch 时展开，嵌套 child 继承 immediate parent 的当前模型，而非最初 root 模型；
- 实际 model、thinking、fallback attempts、launch contract digest 会进入 status/result；
- thinking ceiling、capability ceiling 和 required extension bindings 可单调传给后代；
- fork 会过滤父专属 subagent/control 历史，且会移除不能跨分支复用的 Anthropic thinking signatures；
- foreground 不加载父 ambient extensions，需 MCP/provider extension 的 child 应走 background runner。

需要注意：这些是“每个 run 的派发快照/恢复合同”，不是长期 Agent 的默认配置快照。目标插件仍需决定同一 Agent 多轮之间哪些配置固定、哪些允许显式变更，并在每轮 Task 记录实际选择。

## 8. 测试覆盖与缺口

已检查的代表性测试包括：

- `test/integration/in-process-child.test.ts`：正常 dispose、shutdown 顺序、in-process detached child 在 `disposeChildSessions()` 后继续运行、attached child 因 parent session shutdown 停止、stuck shutdown handler 有界；
- `test/unit/owned-process-tree.test.ts`：POSIX process group、TERM-resistant writer/child、`ps` 枚举失败、脱离 process group 的 descendant 仍活跃时返回 unknown；
- `test/unit/nested-control.test.ts`：child-safe 查询范围、bare interrupt 不触碰隐藏 nested child、owner-gone timeout、live nested resume、停止 run 不可 resume、session root/trusted path/兄弟目录校验；
- `test/unit/stale-run-reconciler.test.ts`：dead PID 修复、sessionless stale、stderr 诊断、重复 reconcile 不重复写结果；
- `test/integration/async-execution.part-2.test.ts`：忽略 timeout SIGTERM 时 hard-kill；
- `test/unit/async-resume.test.ts`、`async-job-tracker`、`result-watcher`、`nested-events`、`retained-nested-route-tracker`：恢复、事件投影、liveness 和结果通知。

仍不足以证明本项目需求的测试：

1. 根 Pi/中间 Agent `SIGKILL` 后，独立监督者关闭三层 retained interactive Agent；
2. 正常 shutdown、reload、session switch、fork 与“刚创建 child”的并发竞态不漏后代；
3. 父退出级联不误杀兄弟树，且每个后代都有退出确认与独立 cleanup 状态；
4. 同一稳定 Agent 多轮复用，旧轮 terminal event 不完成新 Task；
5. 固定 inbox 在创建孙 Agent 前后地址不变，读取非破坏、重复通知可去重、`accepted`/`delivered`/`responded` 分阶段可查；
6. 三层 Agent 各自查询自己创建的全部已退出后代，并分页保持一致快照；
7. 消息投递处于模型 turn、tool call、compaction、queued follow-up 时的故障注入；
8. detached descendant 被 runner/父核心同时 stop、runner 崩溃、控制文件损坏/半写入时的最终收敛。

## 9. Fit matrix

| 需求能力 | 适配判断 | 依据/说明 |
|---|---|---|
| 创建并返回稳定 Agent ID | 部分 | 可返回 run/session/child 标识；没有独立长期 Agent registry。 |
| 同一 Agent 多轮复用 | 部分/偏弱 | 有 persisted session、retained child、revival；通常是新 run，不是存活 Agent 的新 Task。 |
| 双向固定地址消息 | 不满足 | supervisor bridge 是方向性请求-回复；没有通用固定 inbox/cursor/ack 模型。 |
| 异步派发与通知 | 较好 | detached runner、文件 artifacts、completion notifier、明确 delivery 语义。 |
| 三层嵌套 | 部分 | nested route/depth=3、fanout authorization 完整；缺少三层长期资源与父崩溃验收。 |
| 提问/关联回复 | 较好但不等价 | `contact_supervisor`/`replyTo`/超时/late result 做得好；依赖 supervisor 角色，不是通用消息。 |
| 观察、摘要、分页事件 | 较好 | status/widget/Fleet、events、transcript、stale repair 丰富；视图以 run/step 为中心。 |
| 取消轮次、保留 Agent、显式关闭 | 部分 | attached stop/dispose、nested propagation 有；detached 保留语义与父退出级联冲突。 |
| 父退出级联清理 | **不满足** | detached foreground 明确跨 parent shutdown 继续；runner 崩溃后无独立树监督证据。 |
| 显式恢复而非自动重放 | 较好 | stale repair 与 resume 校验丰富；恢复关系仍是 run/session，不是稳定 Agent。 |
| 模型/推理强度继承与实际配置可见 | 较好 | immediate-parent `inherit`、ceiling、contract digest、status/result 记录。 |
| 身份/路径/工具安全边界 | 部分 | route 校验和 capability ceiling 好；allowlist/cwd 不是 OS sandbox。 |
| 并发、深度、输出、队列上限 | 较好 | depth/children/steps、bounded logs、tool/usage budgets；消息 inbox 语义仍缺。 |

## 10. 采用建议与新增成本

### 可采用

- `ChildSession` 抽象及可注入 factory，作为 Pi SDK 适配层；
- foreground/background 两种执行隔离的经验，但重新定义 detached 语义；
- route 文件的安全路径、大小、token 和 metadata 校验；
- `status.json` + append-only events + session file 的分层观测；
- model/thinking/capability/extension 的派发快照和 launch contract digest；
- stale-run 的“未知就保守、不伪造成功”、PID `EPERM` 处理和 process-terminal proof；
- delivery receipt 的阶段化措辞、关联 ID、late response 丢弃规则。

### 不应直接采用

- 以 `runId`/`step index` 充当稳定 Agent ID；
- 以 `contact_supervisor`/native supervisor channel 充当通用双向消息总线；
- 允许 detached child 在父 session shutdown 后继续运行；
- 依赖父进程 `session_shutdown` 或 runner 正常代码路径完成所有级联清理；
- 把 process group、tool allowlist 或 cwd 当作完整安全边界；
- 把 revival session file 当作长期 Agent registry 和新 Task 的唯一状态。

### 预计新增工程成本

在其 executor 之上补齐本项目要求，至少需要：单写入协作核心、稳定 Agent/Task/Message/generation schema、每 Agent inbox 和非破坏游标、可信 caller binding、三层树索引、原子 close barrier、独立父退出 watcher、跨平台 worker termination/确认、恢复时重建父关系，以及对应的 crash/fault-injection 集成测试。这会与现有 async run/result/intercom 两套协议产生明显重叠；更合理的路线是只复用 Pi session adapter，而不是 fork 整个 executor。

## 11. 未决问题

1. 目标插件选择“每 Agent 一个 worker”还是“共享 runner + 核心路由”后，父退出 watcher 的最终部署位置是什么？根核心崩溃时谁仍能发出关闭信号？
2. Windows 上不支持 POSIX process group 时，如何获得可验证的后代退出证据？
3. `Agent` 空闲但 session 保留时，Pi SDK 资源、extension runtime 和模型 runtime 的保留上限是什么？
4. 普通消息是在安全 turn boundary 注入，还是允许唤醒空闲 Agent？两者如何避免消息/成本循环？
5. “子 Agent 可查自己创建的全部后代”在中间 Agent 退出后由谁授权读取：保留的核心、父的 session identity，还是显式恢复后的新代次？
6. inbox 事件日志需要怎样的单写入锁、损坏尾记录恢复和 retention/delete API，才能满足不隐式删除与可重投语义？
7. Pi compaction、queued follow-up 和 `agent_settled` 的组合是否允许在不重放副作用的前提下安全恢复同一 Task？

## 12. Commit-pinned 强引用

以下引用均指向 `ffcc7cfc50a30cd3719246152964c9e002c11e41`，不是浮动的 `main`：

1. [package.json：版本、MIT、入口、测试脚本和 peer dependencies](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/package.json#L1-L78)
2. [`docs/observability.md`：foreground/background 执行与 artifacts](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/docs/observability.md#L5-L12)
3. [`child-session.ts`：in-process child、session API、detached dispose 契约](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/shared/child-session.ts#L1-L9)
4. [`async-execution.ts`：detached runner 启动、日志、process terminal](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/background/async-execution.ts#L555-L627)
5. [`nested-events.ts`：嵌套上限、route token/path 校验](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/shared/nested-events.ts#L24-L31)
6. [`nested-events.ts`：control request 的验证、读取与写入](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/shared/nested-events.ts#L852-L889)
7. [`subagent-runner.ts`：ancestor interrupt/stop/timeout 与 nested 控制传播](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/background/subagent-runner.ts#L2584-L2675)
8. [`subagent-runner.ts`：runner stop/timeout 调用 nested descendant 控制](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/background/subagent-runner.ts#L3462-L3528)
9. [`owned-process-tree.ts` 与测试：process group、SIGKILL、脱离 descendant 的 unknown proof](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/src/runs/background/owned-process-tree.ts#L85-L131) · [测试](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/test/unit/owned-process-tree.test.ts#L19-L95)
10. [`in-process-child.test.ts`：in-process detached child 跨 parent session shutdown 继续运行的直接证据（非 OS 进程退出测试）](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/test/integration/in-process-child.test.ts#L228-L265)
