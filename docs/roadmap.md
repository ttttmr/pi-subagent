# Agent-only 验证路线

当前产品合同见[批准计划](remove-task-plan.md)。旧 P0–P5 Task 版记录仅作为历史对照，不作为新版通过证据。

## 顺序与 oracle

1. 确定性测试：Agent/Message 无业务工作单元；权限、恢复不 spawn/重放、unknown fail-closed、append failure 无外部副作用、代次隔离、close/start/interrupt/suspend 竞态。
2. 原生无模型测试：first-assistant 持久化门、owner 独占、fork 只读、child 启动配置/name、十工具接口（含 agent_config）、桥接认证与 AbortSignal、原生历史类型/游标/截断。
3. 真实 R→A→C：A 创建 C 后继续直接通信，C 提问→A 回复→C 报告，普通 assistant 答案可读，无根代理转发、无 Task completion；验证实际 model/thinking/name。
4. 恢复：原 root 正常退出、所有进程消失；重开后 list 无 spawn；send 到 C 沿用原 A/C ID/session/config，A 没有模型回合；随后 A/C 再直接通信。单独验证旧 v1 原生上下文兼容，不改旧证据。
5. 控制：interrupt 后同一进程继续；close 整树确认退出；resume 先祖先后后代，无模型回合；fork 历史可读、mutation 被拒绝。
6. 严格生命周期：正常退出、root SIGKILL、中间 SIGKILL、busy bridge tool；父退出后 <=3 秒所有相应后代消失，保存 PID+identity 和时间。观察者不能补杀后代，不延长 oracle、不加 reaper。留下受控后代即停止报告。
7. 文档/self-review：当前语义不漂移，历史报告明确标识；类型检查和完整确定性测试重跑，记录新版实际结果与缺口。

## 命令

```bash
npm run typecheck
npm test
PI_SUBAGENT_RUN_ACTUAL=1 node --experimental-transform-types scripts/actual-tree-check.mjs ac
# 模式还包括 restore / close / interrupt / kill / intermediate / busy / fork / legacy / idle
# legacy 使用仓库本地保留的旧实际会话证据；缺该 fixture 时明确失败，不伪造历史
```

真实模型只用 `openai-codex/gpt-5.6-luna` / `high`，最多同时 R/A/C 三个主体，逐模式串行验证；原生元数据不符则失败，无 fallback。耗时测试由当前 Pi 的 tmux-task-manager 管理，不委派实现/评审 Agent。

已执行结果与自审见[新版验证记录](validation/agent-only.md)。新证据写 `.local/implementation/actual-agent-<mode>-<timestamp>/`；旧 `actual-tree-*` 不删除、不覆盖。日志/原生 session 是原始证据，不将模型自述当完成凭据。

## 未覆盖边界

三主体 macOS 不证明四进程兄弟组合或 Linux。并发兄弟隔离以确定性测试覆盖，但不宣称相应真实 oracle 通过。原生无 fsync、跨文件事务或通用递归退出保证；测试通过只证明记录的具体案例。

本地源码安装已有授权且已完成；没有 commit/push/npm 发布或其它工程修改授权。
