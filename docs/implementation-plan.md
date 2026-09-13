# 当前实施计划索引

用户已批准 Agent-only 改版并授权直接开发，不委派实现或评审 Agent。

**已完成基线：[Agent-only 实施计划](remove-task-plan.md)。下一阶段：[Agent TUI 可观察性计划](tui-plan.md)，用户已批准，尚未实现。** TUI 仅补展示层，不改变现有 Agent-only 接口合同。本页取代旧 Task 版 P0–P5 方案。

## 当前进展

- 已重写 Agent/Message core、生命周期 manager、八工具合同、RPC/桥接、原生历史读取与旧格式 projection。
- 已加入随包 Agent coordination Skill，原生 session name 与最小 own/parent ID 注入。
- 类型检查及 76 项确定性/原生无模型测试通过，包含恢复启动中的 suspend 竞态、深层/宽层历史截断。
- 纯消息真实模型验证已覆盖 A/C 直连、恢复、旧 v1 会话兼容、空闲创建、控制及严格退出。保留最初恢复交流失败及后续 Skill 修订复测，详见[新版验证与自审](validation/agent-only.md)。
- README、需求、设计与验证路线已改为当前语义。旧验证报告保留为历史，不作为新版完成依据。

## 入口

- [已完成基线范围与步骤](remove-task-plan.md)
- [已批准 TUI 设计与实施步骤](tui-plan.md)
- [设计和代码导航](design.md)
- [验证路线与硬停止条件](roadmap.md)
- [新版验证与自审](validation/agent-only.md)
- [历史实现验证](validation/implementation.md)

## 授权与缺口

提交、推送、发布及全局配置修改需分别获得用户授权；本地安装状态不作为仓库配置。不修改其它项目，不删除旧 native session/本地验证证据。

真实测试仅 Luna/high，最多同时三个实际主体；四进程组合与 Linux 仍未实测，不能用确定性或三主体证据消除这些缺口。
