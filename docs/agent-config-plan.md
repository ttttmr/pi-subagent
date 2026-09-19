# Agent 配置：修改后代的 model / thinking

状态：**已实现并通过确定性测试**。用户要求先完成本能力，门狗仍未实施。

## 合同

新增第十个工具：

```text
agent_config({ agentId, model?, thinking? })
```

`model` 与 `thinking` 至少提供一个。`model` 必须是 `provider/id`，`thinking` 必须是 Pi 支持的七个级别之一。返回 `{ agent, observation }`，不启动模型回合。

权限是严格后代：调用者只能配置自己的后代，不能配置自己、父级、兄弟或 root。权限检查使用稳定树关系 `isAncestor(callerId, targetId)`，并明确拒绝 self。fork 是只读，统一拒绝。

## 状态语义

- `open`：runtime 依次调用原生 RPC `set_model`、`set_thinking_level`（只调用显式提供的字段），再 `get_state` 回读实际 model/thinking，并把实际值与 `lastObservation` 写回注册表；RPC 返回后若 Agent 已 close/exit，则拒绝落盘。
- 配置、启动和 close 对同一 Agent 通过 per-Agent 操作队列串行化，避免旧启动快照覆盖新配置。
- `stopped`：只写注册表，不创建或唤醒进程；下一次 `send`/恢复启动时使用新配置。
- `starting`：等待已登记的启动 Promise，再重新读取状态并落到 `open`/`stopped` 分支；如果状态仍是 starting 但没有 Promise，返回 `AGENT_STARTING`，不猜测生命周期。
- `closed` / `closing`：返回 `AGENT_CLOSED`；`unknown` 返回 `STOP_NOT_CONFIRMED`。
- open runtime 没有 `configure` 能力时返回 `RUNTIME_CONFIG_UNSUPPORTED`，不修改注册表。

持久化可写性在 RPC 前预检。RPC 成功而最终追加失败时返回 `CONFIG_PERSISTENCE_FAILED`，并把 manager 标记为生命周期持久化不健康，避免继续制造更多状态分叉。

## thinking 的规范化

Pi 会按照目标模型能力 clamp thinking level。thinking 是模型偏好而不是模型身份，因此启动校验只对 model/name 保持严格；启动时回读到的实际 thinking 会覆盖记录中的请求值。这样既避免不兼容 level 让 Agent 因 `PI_SUBAGENT_THINKING_METADATA_MISMATCH` 无法恢复，也修复了创建时显式 model 与继承 thinking 不兼容的同类问题。open 配置同样以 RPC 回读值为准。

model 仍是硬校验：子进程回读 model 与记录/请求不一致时失败，不静默接受模型回退。

## 实现位置

- `src/core/types.ts`：`AgentConfigureInput` 与可选 `AgentRuntime.configure`。
- `src/core/state.ts`：配置输入验证、可写性预检、实际启动观察值落盘。
- `src/core/manager.ts`：严格后代权限、per-Agent 配置/启动串行化、close 后状态复核、生命周期分支、open/stopped 两条路径。
- `src/rpc/agent-runtime.ts`：原生 `set_model` / `set_thinking_level` / `get_state`，配置失败时尽力回滚已改变字段。
- `src/bridge/protocol.ts`：`child_action` 增加 `config` 与字段形状校验。
- `src/extension.ts` / `src/child-extension.ts`：root 与 child 注册并路由 `agent_config`。
- `src/tool-contract.ts` / `src/ui/agent-renderers.ts`：参数合同与配置结果卡片。
- `test/core.test.ts`、`test/extension-routing.test.ts`、`test/native-fast-path.test.ts`、`test/protocol.test.ts`、renderer/fork 测试：权限、状态、RPC、桥接和展示 oracle。

## 验证

```bash
npm run typecheck
npm test
```

真实模型配置切换不是本计划的通过条件；若执行，必须单独记录实际 model/thinking 回读证据。门狗方案见 [stall-watchdog-plan.md](stall-watchdog-plan.md)，本阶段不实现。
