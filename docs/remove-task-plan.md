# Agent-only 实施计划

状态：用户已批准实施（“好继续没什么问题了可以开发了”），批准范围已实现并完成本轮验证，见[验收与自审](validation/agent-only.md)。本文件取代此前暂停的候选方案；旧验证报告不是新版通过证据。

## 目标与合同

仅有持续存在的 Agent 和 Message；不保留 Task、Job、Run 等业务工作单元、成功状态机或结果提交接口。

| 工具 | 合同 |
| --- | --- |
| agent_create({name,cwd,model?,thinking?,message?}) | 必填用途名称（不要求唯一），设置原生 session 名。省略 message 只创建 idle Agent，不启动模型回合；配置在创建时继承调用者快照，后续严格祖先可用 `agent_config` 修改后代 |
| agent_send({agentId,text,delivery?}) | 普通工作、提问、回复、结果均为消息。默认 followUp；steer 在原生安全边界插入，不中止工具 |
| agent_read({agentId,types?,cursor?,limit?}) | 立即返回有界、按时间排列的 user/assistant/agent_message/tool_call/tool_result/event；无 waitMs。只读自己或后代的原生历史，不读祖先私聊 |
| agent_list({recursive?,cursor?,limit?}) | 调用者相对视图：self、直接 parent 固定头部，分页 direct children 或 descendants；含 relation、parentAgentId、name、state/activity |
| agent_status({agentId}) | 执行观察而非工作成功；允许自己、后代及直接 parent 的精简状态，不暴露其对话 |
| agent_interrupt({agentId}) | 对指定后代 clear_queue + abort，保留 Agent/session/后代，不撤销已发生副作用；之后仍可发消息 |
| agent_close({agentId}) | 关闭指定后代整棵子树，逐进程确认退出；保留历史 |
| agent_resume({agentId}) | 显式重开 deliberately closed 后代，沿用 ID/session/config，不启动模型回合。closed 祖先须先重开 |

移除 agent_assign、agent_cancel、task_complete；原始基线不增加 configure、compact、tools、instructions、kind、replyTo 或业务回复状态。`agent_config` 作为后续独立能力见 [agent-config-plan.md](agent-config-plan.md)，原生自动压缩保留。

生命周期 starting/open/closing/stopped/closed/unknown 与 activity idle/generating/tool/compacting/retrying/unknown 分开。idle 不代表工作成功；进程退出不等于 deliberate close。普通 send 可懒唤醒 stopped 目标及必要祖先，unknown 不可重复 spawn。父进程死亡必须使全部后代退出，不引入 guardian/reaper。

## 身份、消息与 Skill

每回合 runtime 控制的系统提示仅追加两行身份：

```text
Your Agent ID: <id>
Parent Agent ID: <id or null>
```

身份和消息包装按用户后续确认统一为英文，正文保持原样；不改写历史会话。名字、工作流、cwd、root 信息不加入身份块。恢复后从运行时重新注入，不信任模型提供的身份。

模型可见消息正文固定为 `[From Agent <sender-id>]\n<text>`。sender 来自认证连接；Message ID、时间及连接信息只留在结构化收据，不混入可见正文。初始消息同样来自创建者。普通 assistant 输出可通过 read 观察，不自动猜测回信关系或广播。

随包提供精简 Skill：工具/状态与常用流程，提醒子 Agent 得到结果或受阻时主动 agent_send 父 Agent。子进程加载与用户一致的全部扩展/skills/项目上下文，再显式叠加本插件 child 入口与此 Skill；不复制父对话；不宣称沙箱。

## 数据与兼容

根原生 Pi session custom entries 是唯一注册表；子原生 session 是对话来源，不建第二数据库/事件日志。查询游标基于追加记录位置，不能只用可变 Message ID；投递状态追加后仍能被读到。投影不暴露 hidden reasoning、RPC 密钥/原始传输或 token stream；工具调用与结果用原生 toolCallId 关联，assistant 文本不重复工具调用。

新写入 version 2，在既有 custom-type 通道上使旧 reader 明确拒绝新 envelope。旧 version 1 只读适配 Agent/Message；Task 仅校验 envelope 后跳过，不重建/执行/转成消息。旧 Agent 无 name 使用稳定 ID 派生名，过时 tools 字段丢弃；旧 Message 业务字段不进入新投影。旧 session/证据不改写或删除，恢复不迁移回写、不自动重放。旧 child 对话仍需真实新消息验证，不能把关系恢复当作兼容通过。

保留原生首次 assistant 持久化门、root owner 独占、fork 只读、代次隔离、异步投递、退出确认、持久化失败仍尽力清理全部进程。

## 步骤 → 验证

1. 重写 core 数据/状态及 manager：无 Task，生命周期与 activity 分离 → 确定性状态/恢复/并发/持久化失败测试。
2. 更新桥接、RPC、root/child 基线工具、身份和名称、Skill → 工具合同与 native 无模型启动/加载/读历史测试。
3. 原生历史有界投影与游标 → 六种记录、追加投递更新、跨恢复游标、权限、截断和敏感内部字段排除。
4. 更新实际模型 harness → 仅 Luna/high，最多 R/A/C 三个实际主体；双向通信、续用、恢复同 ID/session、旧格式恢复后通信、interrupt 后继续、close/resume。
5. 重跑正常退出/root SIGKILL/中层退出/busy 退出 → 沿用 <=3 秒后代消失 oracle，观察者不手动清理后代；失败即记录并停止，不延时或加 reaper 伪造通过。
6. README、requirements/design/roadmap/implementation-plan 与验证 closeout 同步 → 类型检查、全量适用测试、文档链接/语义扫描、自审（不委派 reviewer）。

四进程组合和 Linux 实测缺口不能通过本轮三主体 macOS 测试消除。

## 授权边界

直接在独立 pi-subagent 项目开发，不委派实现/评审，不修改其它项目。提交、推送、发布及全局配置修改需分别获得用户授权。不删除旧证据，不动其它用户会话；测试只操作本轮拥有的会话。
