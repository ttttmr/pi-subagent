# 需求与边界

状态：Agent-only 产品语义已获用户批准；实施验收以[当前计划](remove-task-plan.md)为准，不沿用历史 Task 版通过结论。

## 目标

Agent 是可持续复用的独立协作者，不是一次模型调用。父可创建子，子可创建孙；创建后代不改变自己的收信地址。工作说明、提问、补充、回复、结果都是消息，不增加 Task/Job/Run 或业务成功状态机。

## 用户合同

- 创建需要用途名称和 cwd；名称不要求唯一，原生 session 同名。可不发初始消息，只创建 idle Agent。可选 profile 提供模型/思考强度/系统提示；名称始终由创建参数给出，一个 profile 可创建多个 Agent。
- model/thinking 创建时继承调用者快照，允许创建时覆盖；root/祖先可通过 `agent_config` 修改严格后代的 model/thinking，不能修改 self、父级、兄弟或 root；不可静默回退模型，thinking 以 Pi 回读的模型能力 clamp 值为准。
- send 默认 followUp，可选 steer；忙碌时仍可接收，控制操作不等待模型任务完成。
- list 展示自己、直接父与子/后代；closed/stopped 记录仍可查询。read 即时分页获取自己/后代的六类可见原生记录，不读祖先私聊。
- interrupt 只暂停指定后代的当前回合，不关闭它或它的后代，也不丢弃已排队但未读的入站消息；close 关闭指定后代整树，resume 显式重开 closed，同 ID/session/config，无模型回合。
- restore 恢复关系而非进程。send 到 stopped 才逐层唤醒同一祖先链与目标；closed 须先 resume，unknown 不可猜测为可启动。
- 任意父进程死亡必须使全部后代退出；idle、模型回合结束都不算进程退出。

## 不变量

1. 只有 Agent ID 与 Message ID；进程 PID/代次是内部观察，不是另一个业务工作单元。
2. 发送者由认证运行时确定。模型不提供 caller、密钥或消息身份；身份块只有 own/parent ID。
3. accepted ≠ delivered ≠ 模型处理 ≠ 工作成功；不推测回复关联，不把 idle 当业务完成。
4. 消息只追加、不因 read 删除；恢复不重放不确定操作。晚到投递更新仍能通过读取游标观察。
5. 根原生 custom entries 是唯一注册表，子原生 session 保存对话；不创建第二持久事实来源。新 child 的 `agentId` 等于其 Pi session id，child session 由 Pi `SessionManager` 命名并存于 root session 目录，header `parentSession` 指向直接父 Agent 的 session 文件。此对齐只作用于新会话；旧记录的 `childSessionFile` 路径仍是权威，恢复时按路径打开，不因 session id 不同而拒绝。
6. 配置、关系、生命周期由代码管理，不依赖模型自述；权限检查按稳定树关系执行。
7. 上下文隔离不是文件/OS 权限隔离；不复制父对话。子进程加载与父一致的全部扩展/skills/工程上下文，等同正常 Pi 会话。
8. 持久化前提不成立时不产生 create/send/config 外部副作用；退出清理不因记录写入失败而全部跳过。

## 权限和策略

自己/祖先/后代可定向通信；兄弟、跨 root 默认拒绝。控制只允许后代；读自己/后代；直接 parent 的 status 仅精简观察，不暴露私聊。显式 ID 不等于授权。

bundled Skill 说明简单协作与主动向父报告，不建立角色、审批、DAG 或任务协议。可选的 agent profile 只提供名称、模型和提示词，是可观察配置，不是角色或权限边界。拆分工作、评审、Git/worktree、测试/部署门槛和费用政策由调用方负责。

## 非目标与真实限制

不实现远程/跨设备通信、daemon/reaper/guardian、SDK fallback、数据库/broker、自动重跑副作用、文件回滚、OS sandbox、自动提交/发布或模型配置变更 API。原生自动压缩继续可用，但不增加手动 compact 工具。

原生 session 没有 fsync 或跨文件事务，不保证掉电耐久/exactly-once。旧 v1 只读兼容 Agent/Message，历史 Task 不执行或迁移。Linux 和四进程兄弟组合仍需实测，不能用三主体 macOS 证明。

真实模型验收仅 Luna/high，具体限制见 [README](../README.md#文档与验证)。
