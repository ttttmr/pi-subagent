# 当前实施计划索引

用户已批准 Agent-only 改版并授权直接开发，不委派实现或评审 Agent。

**已完成：[Agent-only 基线](remove-task-plan.md)与[只读 Agent TUI](tui-plan.md)。** TUI 仅补展示层，不改变现有 Agent-only 接口合同。本页取代旧 Task 版 P0 至 P5 方案。

## 当前进展

- 已重写 Agent/Message core、生命周期 manager、十工具合同、RPC/桥接、原生历史读取与旧格式 projection。
- 已加入随包 Agent coordination Skill，原生 session name 与最小 own/parent ID 注入。
- 已加入可选 agent profile：从 Pi 资源目录（项目 `.pi/agents` 与祖先 `.agents/agents`，用户 `getAgentDir()/agents` 与 `~/.agents/agents`）读取标准 agent markdown，只适配 name（选择键）/model/thinking/prompt，创建时把 model/thinking/prompt 快照进 `AgentRecord`；`agent_create` 新增 `profile?`（name 仍必填），新增只读 `agent_profiles`；无 profile 时行为不变。确定性测试覆盖解析、优先级、祖先目录、快照恢复与父子扩链。
- child 身份与 profile 提示改为启动时通过 `--append-system-prompt <child>.system.md` 注入（`before_agent_start` 不在消息驱动回合触发）；真实模型 profile 验证 PASS，见 [validation/profiles.md](validation/profiles.md)。
- 类型检查及 255 项确定性/原生无模型测试通过，包含恢复竞态、历史截断、状态订阅、renderer、agent_config 和查看器导航。
- TUI 三层展示使用简短英文、Self 身份和单状态；概览仅直接父子关系，无关系时隐藏。十工具使用专用模板，发送调用与结果合并为单份回执。真实 Pi 终端验收覆盖宽窄布局、来信展开、输入草稿保留、后台刷新和空状态，详见 [TUI 验证](validation/tui.md)。
- 已实现 `agent_config`：严格祖先权限；open 通过 `set_model`/`set_thinking_level` 后回读，stopped 只更新注册表；starting 竞态、持久化预检、model 硬校验与 thinking clamp 回写均有确定性测试，详见 [Agent 配置计划](agent-config-plan.md)。
- 纯消息真实模型验证已覆盖 A/C 直连、恢复、旧 v1 会话兼容、空闲创建、控制及严格退出。保留最初恢复交流失败及后续 Skill 修订复测，详见[新版验证与自审](validation/agent-only.md)。Watchdog 已按 `messageId` 实现独立请求、关联回复、自动延期与 restore。
- README、需求、设计与验证路线已改为当前语义。旧验证报告保留为历史，不作为新版完成依据。

## 入口

- [已完成基线范围与步骤](remove-task-plan.md)
- [Agent 配置计划（已实施）](agent-config-plan.md)
- [卡死看门狗方案（已实施）](stall-watchdog-plan.md)
- [TUI 设计与实施步骤](tui-plan.md)
- [TUI 验证与剩余边界](validation/tui.md)
- [设计和代码导航](design.md)
- [验证路线与硬停止条件](roadmap.md)
- [新版验证与自审](validation/agent-only.md)
- [历史实现验证](validation/implementation.md)

## 授权与缺口

提交、推送、发布及全局配置修改需分别获得用户授权；本地安装状态不作为仓库配置。不修改其它项目，不删除旧 native session/本地验证证据。

真实测试仅 Luna/high，最多同时三个实际主体；四进程组合与 Linux 仍未实测，不能用确定性或三主体证据消除这些缺口。
