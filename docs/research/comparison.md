# 四个 Subagent 实现的比较与推荐方案

状态：研究汇总与讨论候选，**未批准实现、未运行这些项目的测试、未验证本插件运行能力**。

## 1. 研究依据

四个研究分别由独立的 Luna/high Pi 会话完成；汇总者阅读全部报告、核对四个源码 SHA，并抽查关键代码。nicobailon 报告曾混淆 session teardown 与 OS 进程退出，已由原研究者修正。引用检查修正了两处超出文件末尾的行号。

| 对象 | 固定源码提交 | 独立报告 |
|---|---|---|
| tintinweb/pi-subagents | `e955e29c51b7a6cce37e1108cd2d6c57a77e151c` | [报告](tintinweb-pi-subagents.md) |
| nicobailon/pi-subagents | `ffcc7cfc50a30cd3719246152964c9e002c11e41` | [报告](nicobailon-pi-subagents.md) |
| mjakl/pi-subagent | `8e1b40b51440804246e312ef2a27a6399ded3186` | [报告](mjakl-pi-subagent.md) |
| openai/codex | `1715e55076737158ba61d43158ede504de6d4ce1` | [报告](codex-subagents.md) |

这是固定版本的源码研究，不是全部版本/配置的功能穷举。“未找到证据”不能升级为“绝不支持”。引用可定位不等于所有推断都已实测。

## 2. 核心结论

**没有发现一个可直接满足全部已确认需求的现成实现。建议独立做小核心，借鉴成熟的局部机制，而不 fork 一整个工作流执行器。**

- Codex V2 的长期 Agent、消息与新任务区分，最接近我们想要的产品模型。
- tintinweb 是同进程 SDK 管理、嵌套 ownership、队列与结果通知的直接 Pi 参考。
- nicobailon 对运行控制、模型配置快照、恢复与“不知道就不宣称退出”的证据语义提供了参考。
- mjakl 是较聚焦的 RPC 子进程、settled/进程退出区分、超时和有界输出参考。

加载项目配置、使用 cwd 或允许 worktree，并不等于绑定某个业务项目。我们的“项目无关”指核心不内置业务角色/流程，不是完全忽略项目上下文。

## 3. 关键能力对照

| 维度 | tintinweb | nicobailon | mjakl | Codex V2 |
|---|---|---|---|---|
| 执行形态 | 同进程 SDK session；workflow worker thread 不是 Agent 进程 | 前台同进程 SDK；后台独立 runner | 每次调用 Pi RPC 子进程 | 同一 Codex 进程中的 conversation/thread，不是每 Agent 一个 OS 线程/进程 |
| 身份和复用 | 内存 record 可 resume，重开可能换 ID | run/session/retained/revival，多种执行模式 | named Pi session 可续用，每次执行仍结束进程 | 持久 thread ID/path，多轮驻留/惰性加载 |
| 双向交互 | steer 下发、结果上报；非通用 inbox | supervisor 问答与运行控制 | 主要初始 prompt、流输出、最终结果 | 双向 mailbox；消息与唤醒任务分开 |
| 父任务结束 | 完成路径停止所拥有的 children | 随 attached/detached/run 模式而异 | 单次委托收尾，session 可保留 | 完成/中断后仍能继续工作 |
| 父退出级联 | 同进程消失与逻辑子树 abort 有机制；不能把任务结束当退出 | session teardown 故意保留 detached child；后台进程另有语义 | 单次取消进程组不证明任意父死亡清理整树 | legacy 显式 close 有 live 子树关闭；不能套用为 V2 任意退出保证 |
| 每层列全部子 Agent | 所有权查询有，未找到完整枚举接口 | run/step/tree 观测丰富，非所需 Agent 历史列表 | 未找到 child registry/query | live tree 列表，需补直接子列表、历史与摘要 |
| 可靠消息记录 | 非持久 inbox | 文件控制协议/事件丰富，但非统一稳定 Agent inbox | 非通用消息服务 | 输入队列/rollout，非强制 Message ID + 持久投递账本 |
| 最值得借鉴 | SDK seam、嵌套权限与并发互等问题 | 证据化状态、恢复和实际配置 | RPC 接入、超时/退出处理 | Agent 与任务分离、显式通信、父子图 |

### 已抽查的决定性证据

1. tintinweb 的 `agent-manager.ts` 成功/失败路径在 905/934 行调用 `abortOwnedChildren`，随后才调用 `settleRun`；不是 `settleRun` 方法内部完成级联。业务结论不变：任务结束就会停止 children，不符合我们保留空闲 Agent 的需求。[代码](https://github.com/tintinweb/pi-subagents/blob/e955e29c51b7a6cce37e1108cd2d6c57a77e151c/src/agent-manager.ts#L895-L940)
2. nicobailon 的测试是在同一进程中调用 `disposeChildSessions()`，断言 detached child 未被 abort。它证明跨 **session teardown** 继续，不证明跨 OS 进程死亡存活。[测试](https://github.com/nicobailon/pi-subagents/blob/ffcc7cfc50a30cd3719246152964c9e002c11e41/test/integration/in-process-child.test.ts#L228-L265)
3. mjakl 的 `session_shutdown` handler 清理输出 artifact 目录；这一个 hook 不能作为整树退出证明。[代码](https://github.com/mjakl/pi-subagent/blob/8e1b40b51440804246e312ef2a27a6399ded3186/index.ts#L719-L742)
4. Codex V2 的两个消息工具共用提交路径，区别是 `QueueOnly` / `TriggerTurn`；来源由当前 session 生成，成功回传不是业务处理完成。[代码](https://github.com/openai/codex/blob/1715e55076737158ba61d43158ede504de6d4ce1/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs#L1-L144)

## 4. 推荐的最终讨论候选

### 4.1 一个包、一个管理核心、多个独立 Pi 会话

```text
Pi 扩展：模型工具 + 用户状态展示
  └─ 本次根会话的 AgentManager（逻辑模块，不是全局 daemon）
       ├─ Agent A / SDK worker / Pi session
       ├─ Agent B / SDK worker / Pi session
       └─ Agent C / SDK worker / Pi session，parent=A
```

仍建议优先验证每 Agent 独立 SDK worker 进程。原因不是“子 Agent 天生必须是进程”，而是单个 Agent 的异常/关闭控制需要明确边界。tintinweb/Codex 证明同进程会话是有效替代；如果 worker 打包/IPC 的成本超过收益，应由实验决定改选，不同时实现两套后端。

所有创建请求都进入同一个核心。A 创建 C 不新建消息管理器，不改 A 的地址。根核心拥有物理进程，parent 关系决定逻辑生命周期和查询范围。

### 4.2 对模型只保留三种业务 ID

- `agentId`：稳定协作者；每轮结束保持不变。
- `taskId`：同一 Agent 的一轮任务，用于派发、等待、取消、结果关联。
- `messageId`：通信、回复、重投和诊断关联。

执行代次/连接身份由代码维护，不让模型携带凭证；显示名称不是唯一身份。首版不增加路径别名、角色市场或更多任务容器概念。

### 4.3 消息与任务分开

普通消息不自动创建新任务。新任务必须显式派发，消息可选择安全边界投递或留待后续读取。问题/回复关联同一个任务，不能为了回复再创建一轮无关任务。

借鉴 Codex 的消息与唤醒区分，但不能照搬“成功返回空文本”作为唯一回执：插件至少返回 messageId、目标和实际达到的阶段。

只记录可证明的事实：**已接受、已进入上下文、已有相关回复**。不加入无法可靠检测的“模型已经理解/处理”状态；模型回应也不证明要求被正确执行。任务成功仍是有证据支持的结果声明。

管理器统一消费 worker 事件、持久记录和投递，Agent 查询是非破坏性的。模型不用手动 ACK 整个队列，等待也不取得或切换消费权。

### 4.4 生命周期严格跟父绑定

一轮结束 → 空闲保留；关闭/父退出 → 整棵后代树停止，记录保留。

先停止本子树的新任务/创建，再取消执行并确认退出；中间 A 退出必须关闭 C，不能误关 B。正常退出、session teardown、崩溃、SIGKILL 是不同测试，不相互替代。

根核心死亡时不能指望它运行清理回调。worker 的控制连接失效退出及 OS 级进程清理需要专门探针；若 worker 自身阻塞使方案无法满足有界清理，应明确阻塞实现路线，而非降低不变量。超时不能直接标“已终止”，必须保留未知/清理失败并收集实际证据。

不承诺清除任意 shell 自行脱管的外部服务或回滚文件副作用；这与关闭受控 Agent 资源是两件事。

### 4.5 每层都有完整查询能力

`agent_list(parentAgentId, recursive?, cursor?, filter?)` 列创建记录；`agent_status(agentId)` 查看详情。至少自己的直接子 Agent 可查；整树展开显式且受权。退出和启动失败条目仍保留。

列表信息：ID/父 ID、状态、当前任务、等待原因、模型/推理强度、cwd、最后活动与观测时间、退出原因、结果摘要。全文日志另读，避免主会话被日志淹没。未知状态不推断为退出。

### 4.6 不搬进首版的东西

- 工作流脚本/VM、DAG、自动审批和 Git/worktree/合并逻辑。
- 多执行后端、跨根会话接管、远程服务、后台驻留 daemon。
- 四层资源配额、完整公平调度、文件锁和自动变更合并平台。
- 每条消息的 Processing/Handled/Completed 多重“业务状态”。

保留必要的并发、深度、存活 Agent 数和消息/输出上限。不能简单照搬“nested 不占并发槽”而导致无界扩张；也不能让等待子任务的父任务占满全部可运行额度。这是首批确定性测试的重点。

文件写冲突由调用方选择不同 cwd/worktree 或任务拆分解决，插件只公开工作目录和风险，不接管项目工程流程。

## 5. 最小验证顺序

不是实现授权；细节仍见[路线图](../roadmap.md)。

1. **生命周期探针**：根→A→C，加兄弟 B；A 空闲时 C 仍可用，A 关闭后 C 退出、B 不受影响；根强杀后无受控 Agent 残留。
2. **同一套树的通信探针**：创建 C 前后分别向 A 发消息；A 等 C 时收上游消息；消息 ID 可对账，查询/通知不改变路由。
3. **身份与查询探针**：同 A 两轮不同 Task；旧结果不完成新任务；每层查询都包含正确的活动/失败/退出记录。
4. **持久与竞态探针**：接受后崩溃、创建与关闭并发、取消与排队消息并发、reload；不自动重跑副作用任务。
5. 再接工具 schema 和最小状态展示，最后做独立安装验证。

首轮先用 fake worker/可控屏障验证机械状态，再用 Luna/high 测 Pi 集成。所有外部案例仅作源码参考，本次未执行它们的测试。

## 6. 后续讨论与已确认决策

用户已确认**上下文默认隔离，插件尽可能简单**。默认只给任务说明、指定材料和明确选择的项目上下文，不自动复制父对话。必要摘要可直接放入任务说明，首版不预设历史继承模式或 fork 配置体系。

SDK worker 与 RPC 子进程仍是候选技术路线，需要比较真实实现成本；此前优先验证 SDK worker 的建议不是已批准选型。二者都有独立进程，不应把区别误说成有无进程隔离。

本方案是汇总者的推荐，独立研究者的全部建议并不自动成为产品需求或实现批准。
