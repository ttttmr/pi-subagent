# 实现验证报告（Task 版历史）

> 本报告保留旧版验收事实，不是当前 Agent-only 改版的通过证据。当前合同与验证路线见 [Agent-only 计划](../remove-task-plan.md) 和[验证路线](../roadmap.md)。下文状态、接口、测试数量与安装描述均指旧版时点。

## 当前状态：本地候选实现已交付；完整 P0–P5 验收仍有缺口

本地 package 的当前实现包括：

- `src/extension.ts`：root Pi 扩展、工具注册、单 root owner 和 manager 生命周期。
- `src/child-extension.ts`：原生 child session 的认证桥接、MESSAGE 接收、delivery evidence、watchdog 和关闭命令。
- `src/core/`：Agent、Task、Message 状态机、权限、恢复、懒唤醒和 subtree close。
- `src/native/`：Pi `appendEntry` state port、native persistence gate、fake port 和 root owner exclusivity。
- `src/rpc/`、`src/bridge/`、`src/lifecycle/`：严格 JSONL RPC、macOS/Linux UDS、连接认证、settlement 等待和父进程 watchdog。

关系状态只写入 root Pi session 的 native custom entries；每个 Agent 使用原生 Pi child session。没有增加独立关系 JSONL、数据库、broker、daemon、reaper 或 SDK fallback。

## 已运行验证

```text
npm run typecheck  tsc --noEmit passed
npm test           60 passed
```

最终包元数据已按 Pi 约定声明宿主 API/typebox peer dependencies，本地 lockfile 离线更新；只加载 root extension，未做全局安装或发布。最终完整测试 `.local/implementation/direct-final-tests.log` 为 60 项全部通过，语义类型检查 `.local/implementation/direct-final-typecheck.log` 通过；包含干净临时目录的真实 native package 加载。此前 `.local/implementation/direct-package-tests.log` / `direct-package-typecheck.log` 保留。包含真实双 root 争抢同一 owner 的拒绝、真实新 session 的注册工具在首个 assistant 前拒绝 create（不产生 state records 或模型调用）、持久化故障清理，以及前轮全部回归。新 session 最初断言误以为 entries 为空，实际含原生 model_change/thinking_level_change；已改为核验准确配置与前后 entries 不变，失败日志 `direct-native-root-gate.log` 保留。此前 56 项 `direct-cancel-full-round2.log`、58 项 `direct-cleanup-tests.log` 和 51 项 `direct-integrity-tests-round3.log` 均保留。

此前完整测试原始输出：`.local/implementation/direct-query-settlement-tests.log`，43 项全部通过；包括同进程原生 RPC Luna/high 配置核验（无模型回合）、配置快照、取消投递竞态、重叠任务拒绝、失败 reopen 不改状态、有界分页/异步 read 和新回合清除旧 settlement。此前 38 项输出保存在 `direct-config-tests.log`，42 项输出在 `direct-query-tests.log`，35 项输出在 `direct-fork-protocol-tests.log`（含 fork 路由、迟到断连回复、协议形状和超长行拒绝回归）。此前 29 项输出保留在 `.local/implementation/direct-native-regression-round2.log`。包括确定性权限/状态机/竞态测试、原生存储、root 扩展加载和 child RPC 启停；没有真实模型推理。此前“21 TypeScript files checked”只是语法检查，不是语义类型检查，不能当作 typecheck 证据。

该轮覆盖了 child 取消越权拒绝、迟到回复 evidence、结果与 settlement 乱序、停止过程中延迟唤醒、创建/关闭竞态，以及原有恢复、关闭、权限、存储和 framing 路径。watchdog 提前启动、桥接断开退出以及独立 disconnect 回归也已通过这轮完整测试。之后增加产品扩展的 fork/startup 只读路由回归：复制的原 authority 可查询，所有 mutation 被拒绝，不获取 owner/socket、不写入历史；多 authority 混杂明确拒绝。该部分是直接调用扩展的确定性测试，尚不代表原生 UI fork 端到端验证。

另运行了一次受限真实模型验证：

- provider/model：`openai-codex/gpt-5.6-luna`
- thinking：`high`
- 调用：一条明确要求返回 `ACTUAL_MODEL_OK` 的消息
- 结果：原生 `get_state` 元数据匹配；目标 custom message 有 correlated delivery evidence；随后收到 assistant `ACTUAL_MODEL_OK` 和 `agent_settled`；child 正常退出

可重复命令：

```bash
PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:actual
```

未设置环境变量时该命令只打印 skip，不会产生模型调用。

## 三层真实调用与退出验证（直接修复轮）

只使用 `openai-codex/gpt-5.6-luna` / `high`，每轮最多同时 R/A/C 三个测试进程。原生 root 扩展真实调用 `agent_create`，A 经桥接真实创建 C；A/C 的 `task_complete` 均与 native settlement 对账为 succeeded。

| 场景 | 结果 | 退出证据 | 原始目录（`.local/implementation/` 下） |
| --- | --- | --- | --- |
| root 正常 EOF | PASS | R/A/C 34 ms 内消失，无 observer 子进程信号 | `actual-tree-normal-2026-09-13T12-33-50.044Z/` |
| root SIGKILL | PASS | R/A/C 70 ms 内消失，无 observer 子进程清理 | `actual-tree-kill-2026-09-13T12-34-29.615Z/` |
| 中层 A SIGKILL | PASS | A/C 66 ms 内消失，R 身份不变且仍存活，随后正常关闭 R | `actual-tree-intermediate-2026-09-13T12-35-37.351Z/` |
| C completion 调用等待期间 root SIGKILL | PASS | 暂停 R 后观察 C 原生 task_complete toolCall 尚无 toolResult，再 kill R；R/A/C 69 ms 内消失 | `actual-tree-busy-2026-09-13T12-36-41.929Z/` |

每个目录保存 `result.json`、RPC `events.json` 和完整原生会话；注入前绑定 PID 与进程身份。退出时延是本机观测，不是跨平台保证，也未单独归因于 watchdog 或 EOF。首轮正常退出脚本因 `--tools ""` 同时禁用了扩展工具而未创建子树；失败原始目录 `actual-tree-normal-2026-09-13T12-31-05.546Z/` 保留，R 已退出。修正为明确工具 allowlist 后再运行，不是产品生命周期失败重试。

## 三层真实恢复与同会话惰性唤醒

`actual-tree-restore-2026-09-13T12-45-54.520Z/`（同上原始目录前缀）结果 PASS。第一轮 R/A/C 完成结构化任务后正常退出，39 ms 内全部消失；重开原 root 会话并真实调用 `agent_list`，没有启动子进程或新增 A/C 模型消息。随后向 C 发普通 MESSAGE：先唤醒 A，再启动同 Agent ID、同会话路径的 C。A 的 assistant 条目仍为 2；C 从 1 增为 2 并回答唯一 marker，Task 总数仍为 2，没有重跑旧任务。第二轮正常关闭后全部受控进程消失，无 observer 子进程清理。

两轮依次使用各自拥有的 R/A/C 测试进程，没有超过同时三个测试主体；真实 assistant provider/model 和 root thinking 元数据检查通过，均为 Luna/high。此验证在后续协议形状校验变更前执行；受影响的恢复路径已在下文 13:55 的最终生产代码复验中再次通过。

## 真实异步问答、配置覆盖与同进程第二任务

`actual-tree-question-2026-09-13T13-10-47.470Z/` 结果 PASS。R/A/C 真实完成两项初始任务后，R 以 `modelOverride=openai-codex/gpt-5.6-luna`、`thinkingOverride=high` 向 A 分派第二项任务；A 的进程和原生会话路径不变。A 向 R 发送带 Task ID 的 question，R 从模型可见 envelope 取得发送者和 Message ID 并发送 correlated reply；question 为 responded、reply 为 delivered，A 在回复回合报告唯一 marker，新的 native settlement 才将第三项 Task 记为 succeeded。R/A/C 的实际 assistant 均为 Luna，运行元数据为 high；本次没有其它模型或超过三个并发测试主体。

正常关闭后 R 65578、A 66702、C 67682 在 40 ms 内全部消失，没有 observer 给子进程发送清理信号。结果保存在目录中的 `result.json`、`events.json` 及原生会话；本轮使用当前分页、配置、取消和 settlement 修复后的代码。

## 原生 clone/fork 的历史只读验证

`actual-tree-fork-2026-09-13T13-17-34.566Z/` 结果 PASS。R/A/C 真实完成任务后通过原生 RPC `clone` 创建不同 ID、不同路径的新 session；原树 A/C 自动退出。fork 保留 26 条原 authority 的 native state records，真实 `agent_list` 成功，`agent_send` 明确返回 `PI_SUBAGENT_FORK_READ_ONLY`，操作前后全部 state records 严格相同。原生会话和新会话的实际 assistant 均核对为 Luna，运行 thinking 为 high。最终正常关闭 R 用时 26 ms，无 observer 子进程信号。

随后直接修复了配置忙时误停运行中子树，以及损坏记录/重复 sequence/非法状态/循环或缺失祖先/authority 不匹配的恢复拒绝。原本 unknown 的未确认进程禁止自动唤醒，避免重复启动；常规已停止恢复仍允许新 MESSAGE 惰性唤醒。确定性回归还覆盖 128 Agents、1024 Tasks、2048 Messages 上限，并确认拒绝操作不追加 native records。受影响复验已完成。首次复验 `actual-tree-restore-2026-09-13T13-24-03.865Z/` 失败：退出事件先移除 runtime，随后 close 成功被误判为 unknown，恢复发送返回 STOP_NOT_CONFIRMED；没有遗留进程。修正成功退出与 runtime 引用判断的分支，并加入确定性回归后，以下真实 Luna/high 复验全部通过（目录位于 `.local/implementation/`）：

| 模式 | 原始目录 | 退出观测 |
| --- | --- | --- |
| restore | `actual-tree-restore-2026-09-13T13-28-39.156Z/` | PASS，30 ms |
| normal | `actual-tree-normal-2026-09-13T13-29-24.902Z/` | PASS，41 ms |
| kill | `actual-tree-kill-2026-09-13T13-29-48.040Z/` | PASS，74 ms |
| intermediate | `actual-tree-intermediate-2026-09-13T13-30-13.578Z/` | PASS，82 ms |
| busy | `actual-tree-busy-2026-09-13T13-30-36.596Z/` | PASS，73 ms |

未扩大原有超时或添加清理进程。此轮通过不等于剩余 P0–P5 包验收和自审已完成。

## 取消任务与后续响应复验

`.local/implementation/direct-cancel-round2-*.log` 对应以下真实 Luna/high 测试；root 从 package 目录加载扩展，每轮最多三个 R/A/C 主体：

| 模式 | 原始目录（`.local/implementation/`） | 结果 |
| --- | --- | --- |
| cancel | `actual-tree-cancel-2026-09-13T13-49-04.350Z/` | PASS；A 的 30 秒 agent_read 等待被原生 abort 中断，任务 cancelled，A/C 同 PID 仍活；A 随后原会话回答新 marker，任务没有重跑；最终退出 43 ms |
| question | `actual-tree-question-2026-09-13T13-49-47.035Z/` | PASS；第二任务问答、配置覆盖、correlated reply 与 settlement；最终退出 35 ms |
| busy | `actual-tree-busy-2026-09-13T13-50-45.152Z/` | PASS；等待中的 bridge tool 未阻止父退出级联；63 ms |

此前取消测试暴露 child tool 没有传播 AbortSignal：确定性测试修复前仍等待，修复后及时拒绝。原始日志 `direct-child-cancel-before.log` / `direct-child-cancel-after.log` 保留。取消等待仅终止本地等待，不能撤销 root 已接受的操作。

两次脚本失败同样保留：`actual-tree-question-2026-09-13T13-39-23.056Z/` 中模型改写了任务 marker，严格结果比较失败；`actual-tree-cancel-2026-09-13T13-45-52.014Z/` 中实际取消成功，但脚本在 root streaming 时发送普通 prompt，被 RPC 拒绝。后者修正为显式 followUp 并检查 RPC success；未扩大等待时间。两次失败均无残留测试进程，不算作通过结果。

`actual-tree-fork-2026-09-13T13-38-54.448Z/` 再次通过原生 fork 历史只读验证。

## 生命周期持久化故障修复后的复验

确定性故障注入证明 native append 失败不会阻止所有已拥有后代的清理，也不会从同步 runtime callback 产生未处理异常；当前 manager 报错并拒绝继续协调，不伪造已写入证据。

在同一生产代码上真实 Luna/high 复验：`actual-tree-normal-2026-09-13T13-54-46.698Z/` PASS（50 ms）、`actual-tree-intermediate-2026-09-13T13-55-09.785Z/` PASS（88 ms）、`actual-tree-restore-2026-09-13T13-55-35.119Z/` PASS（36 ms）。目录前缀仍为 `.local/implementation/`；无 observer 后代清理，未扩大超时。

原 13 项审查发现的机制/证据映射见[直接自审对照](direct-self-review.md)，不宣称这是另一次独立审查。

## A/C 直接双向通信补验

新增 `scripts/actual-tree-check.mjs` 的 `ac` 与 `ac-restore` 模式。此前真实三层创建只证明 A 向 C 投递初始任务，C 的 `task_complete` 写入根管理器，不能当作 C 主动发消息给 A。

补验路径是 R 只向 A 分派一项新任务，随后 **A 自己向已有 C 分派任务 → C 向 A 提问 → A 按 question Message ID 回复 → C 向 A 发送结果消息 → A/C 各自完成任务并等待 native settlement**。检查双方原生 session 中真实 `agent_send` 调用及收件 envelope，不能用 R 代转、打印文本或单独 task_complete 代替双向消息证据。

`ac-restore` 先正常关闭全部 R/A/C，再打开原 root session；验证列表不启动 child、新消息按原 Agent ID/session 懒唤醒 A/C，随后执行同一双向路径与两项新任务，并确认旧任务没有重跑。两种模式顺序执行，最多同时三个主体，固定 Luna/high；使用原有 120 秒业务等待和 3 秒退出 oracle，不扩大超时、不由 observer 清理后代。

```bash
PI_SUBAGENT_RUN_ACTUAL=1 node --experimental-transform-types scripts/actual-tree-check.mjs ac
PI_SUBAGENT_RUN_ACTUAL=1 node --experimental-transform-types scripts/actual-tree-check.mjs ac-restore
```

| 模式 | 原始目录（`.local/implementation/` 下） | 结果 |
| --- | --- | --- |
| ac | `actual-tree-ac-2026-09-13T14-13-10.588Z/` | PASS；C→A question 为 responded，A→C correlated reply 与 C→A report 为 delivered；两项新任务 succeeded，原进程/session 复用；最终自动退出 35 ms |
| ac-restore | `actual-tree-ac-restore-2026-09-13T14-13-59.150Z/` | PASS；全部退出后重开原 root，列表不启动 child，原 Agent ID/session 懒唤醒后 A/C 双向问答及结果消息通过；两项新任务 succeeded，两项旧任务保持不变；最终自动退出无残留 |

本轮 `direct-ac-typecheck.log` 与 `direct-ac-tests.log` 记录类型检查及 60 项测试通过，脚本 `node --check` 通过。真实运行完整输出为 `direct-ac-live.log`、`direct-ac-restore-live.log`，各原始目录保留 `result.json`、RPC events 与 native sessions。两轮第一次运行均通过；事后逐份核验全部 native assistant 模型为 Luna、root 在本轮只调用 agent_assign 而未代转消息、所有已记录进程身份均已消失。运行工具等待及清理均沿用原有边界，没有修改产品代码或增加代理进程。

恢复轮的消息关联示例：C→A question 为 responded；A→C reply 的 replyTo 指向该 question；C→A report 为 delivered。原始消息 ID 仅保留在本地证据中。A/C 的原生 session 均含对应收件 envelope 与真实发送工具调用，两项任务的 structured result 和 native settlement 均已对账为 succeeded。

## 交付与验收差异

| 门槛 | 当前证据与结论 |
| --- | --- |
| P0/P1 core、native state | 确定性状态/权限/恢复/故障回归，真实新 session gate 与双 owner 拒绝通过；native entries 为唯一 registry |
| P2/P4 RPC、嵌套、消息与恢复 | 真实 R/A/C、同进程第二任务、question/reply、取消后响应、同会话懒恢复与 native clone/fork 通过；A/C 直接双向通信及原 session 恢复后主动通信/新任务也已补验通过 |
| P3 生命周期 | 本机 R/A/C 正常/root kill/中层 kill/busy 集合通过，无 observer 清理；**计划要求的 R/A/C 加兄弟 B 四进程组合未执行**，因为用户限制最多三个并发实际测试主体。兄弟权限/清理仅有确定性证据，不能视为原四进程 oracle 已通过 |
| P5 包与使用说明 | 最终 package 目录加载、60 项测试、类型检查和 README 使用/错误说明完成；由于上述 P3 差异，不声明完整首版验收通过 |

本轮代码和文档保留在本地，未 commit/push、全局安装或发布。没有再次委派实现或审查；自审不冒称新的独立审查。若要关闭原计划的完整验收，需要明确决定四进程测试与三个并发上限如何协调，而不是悄悄扩大测试规模或缩减 oracle。

## 尚未证明的边界

- 本次真实验证不是掉电测试；Pi 写路径没有 `fsync`，`accepted` 不是 durable receipt。
- 没有宣称 exactly-once、通用原生递归清理或跨平台无条件父死亡保证。
- 创建/关闭竞态已有确定性回归，上表证明了所列本机父退出集合；busy 场景覆盖桥接 completion 调用等待，不是任意同步阻塞 JS、外部 shell 或 detached 工具子进程保证。完整多层真实恢复已有上述证据；question/reply 与配置覆盖的真实模型组合已有上述证据；原生 RPC clone/fork 和资源上限拒绝已有上述证据；损坏/unknown 恢复与持久化故障有确定性回归，最终受影响的正常退出、中层退出和恢复已有上文复验；不据此宣称所有异常组合均已实测。任何受控 descendant 留存都应作为失败报告。
- 三层真实模型脚本 `scripts/actual-tree-check.mjs` 使用明确的 Luna/high R/A/C，保留原生会话和进程身份，不以 observer 清理子进程掩盖失败；其结果与上述单模型验证分开记录。
