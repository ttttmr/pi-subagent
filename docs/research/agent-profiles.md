# 子 Agent 配置与身份（Agent Profile）研究与候选设计

状态：**已按用户决策实现**（profile 参数、Pi 资源目录、name/model/prompt、`agent_profiles`）。外部资料核对时间：2026-09-16；外部实现字段清单来自官方文档/源码链接，本机未逐项实测。最终方案与实现见文末“最终决策与实现”。

## 1. 现状核对：我们现在支持到什么程度

当前是“**每次创建逐字段传参 + 运行时两行身份**”，没有可复用的配置层。

| 能力 | 现状 | 证据 |
|---|---|---|
| 创建期配置 | `name`、`cwd`、`model`、`thinking`、可选初始 `message` | `src/tool-contract.ts` `AgentCreateParameters`；`src/extension.ts` `createChild` |
| 配置快照固定 | 支持。创建时写入 `AgentRecord`，之后不可改；启动时校验实际 model/thinking/name 与记录一致 | `src/rpc/agent-runtime.ts` `PI_SUBAGENT_*_METADATA_MISMATCH` |
| 身份注入 | 仅两行 `Your Agent ID` / `Parent Agent ID`（根为 `null`） | `tool-contract.ts` `agentIdentityText`；`child-extension.ts` `before_agent_start` |
| 可复用的命名配置（profile/角色） | **无** | 无相关类型、解析或发现代码 |
| 配置发现与枚举 | **无**（模型无法查询“有哪些可用的子 Agent 配置”） | 无 `agent_profiles` 工具 |
| 每个 Agent 的工具范围 | **无**，子进程按其 cwd 正常发现并加载全部工具 | `rpc/agent-runtime.ts` 启动参数 |
| 每个 Agent 的额外 skills | **无**，只强制叠加 bundled `agent-coordination` skill | 同上 |
| 识别与展示 | `name` + state/activity；list/status 无角色/配置信息 | `core/state.ts` `agentSummary` |

结论：**“配置”只覆盖单次创建参数，“识别”只覆盖 own/parent ID 和会话名。** 没有 Claude Code / Codex 那种“定义一次、按名复用、可按类型选择”的 subagent profile。

> 术语歧义：问题里的 “profile” 可能指两件事，本文件以 (a) 为主。
> (a) **子 Agent 配置**：`agent_create` 可引用的命名配置（Claude Code `subagent_type`、Codex `agent_type`）。
> (b) **会话级 profile**：给任意 Pi 会话（含根）用的预设（Codex `--profile`、Claude Code `--agent`）。这更接近 Pi 现有 `preset.ts` 示例扩展，与子 Agent 无关，除非你明确要它，否则不在本候选范围内。

## 2. 外部对照

### 2.1 Claude Code：markdown + YAML frontmatter，body 即系统提示

- 位置：项目 `.claude/agents/*.md`、用户 `~/.claude/agents/*.md`，另有 managed / plugin / session 级。
- 必填 `name`、`description`；`tools`、`model` 可选，省略即继承。
- 文档列出的字段（18 项）：`name`、`description`、`tools`、`disallowedTools`、`model`、`permissionMode`、`maxTurns`、`skills`、`mcpServers`、`hooks`、`memory`、`background`、`omitClaudeMd`、`effort`、`isolation`、`color`、`initialPrompt`、`experimental`。
- **body 是子 Agent 的系统提示，替换默认系统提示**，不是追加。
- 选择方式：`subagent_type`；`description` 驱动主模型何时委派。
- 优先级：managed > session/CLI > project > user > plugin。
- 关键限制：父会话的 permission mode 会覆盖子 Agent 的 `permissionMode`；plugin 提供的 subagent 忽略 `hooks`/`mcpServers`/`permissionMode`。
- 来源：<https://code.claude.com/docs/en/subagents>（网络核对，未在本机 CLI 实测；本机 `~/.claude/agents/` 为空）。

对我们的启示：**“名字 + 描述 + 提示词 + 模型/工具范围”是核心，其余字段大多属于其运行时专属能力（hooks、MCP、worktree、后台模式），不应照搬。**

### 2.2 Codex：配置 profile 与自定义 agent 角色是两层

- 环境级 profile：`codex --profile <name>`，0.134+ 用独立 `<name>.config.toml` 叠加在 `~/.codex/config.toml` 上（旧 `[profiles.x]` 形式不再推荐）。用于模型/推理强度/审批/沙箱/provider 等全局默认。
- 自定义 agent 角色：`~/.codex/agents/*.toml`（个人）、`.codex/agents/*.toml`（项目）；字段含 `name`、`description`、`developer_instructions`，以及可选的 model / reasoning / sandbox / MCP / skills；`[agents]` 段可设启用、并发上限、默认子 Agent 模型与推理强度。
- 选择方式：MultiAgent 工具的 `agent_type`（V1 `spawn_agent`、V2 `spawn_agent` 均可带），与运行实例名分离。
- 已知不稳定（截至研究时）：V2 `fork_turns` 缺省为 `all` 时会拒绝显式 `agent_type`/model/reasoning 覆盖；部分模型/客户端只暴露精简 schema，`agent_type` 直接不可用。
- 来源：<https://developers.openai.com/codex/config-advanced>、<https://learn.chatgpt.com/codex/agent-configuration/subagents>、openai/codex issues #20077、#31893。

与我们早期研究一致（`docs/research/codex-subagents.md`）：**role/model/reasoning 是受控配置，prompt 里的角色描述不是权限边界。** 这正好支持我们的设计边界。

### 2.3 同生态参考：nicobailon/pi-subagents

- Agent = markdown：YAML frontmatter + body（系统提示）。
- frontmatter 例：`name`、`description`、`aliases`、`thinking`、`systemPromptMode`、`inheritProjectContext`、`inheritSkills`、`tools`、`defaultContext` 等。
- 发现优先级（低到高）：builtin < 已安装包（`package.json` 的 `pi-subagents.agents`）< user `~/.pi/agent/agents/**/*.md` < project `.pi/agents/**/*.md`（并兼容 legacy `.agents/**/*.md`）；另可配 `subagents.agentScanDirs` / `agentExcludeDirs` / `agentScope`。
- 来源：`.local/research/nicobailon-source/docs/agents.md`（本地固定源码 checkout）。

注意：它已占用 `~/.pi/agent/agents/` 与 `.pi/agents/`。**如果我们也用同一路径，两个插件会互相覆盖同名 agent，必须选择自己的命名空间或显式声明兼容。**

## 3. 候选设计（推荐：最小的可选配置层）

> 以下为调研阶段的候选，已被文末“最终决策与实现”取代；保留作为取舍背景。

产品原则不变：Agent 仍是持久 Pi 会话，只上报可证明事实；**profile 是“创建时快照的配置 + 上下文约束”，不是权限沙箱，也不引入任务/DAG/结果协议。**

### 3.1 文件与发现

- 格式：markdown + YAML frontmatter，body 为角色提示。字段先只做 Pi 真能强制的那几个：

```yaml
---
name: reviewer
description: 只读代码评审，报告证据不修改文件
model: openai-codex/gpt-5.6-luna
thinking: high
promptMode: replace      # append | replace，默认 append
tools: read, grep, find, ls, bash   # 非 agent 工具的 allowlist，缺省继承
skills: agent-coordination           # 在环境 skills 之上追加
---

你是只读评审 Agent。按证据报告问题，不做修改。
```

- 建议目录（**自有命名空间**，避免与 nicobailon 冲突）：
  - 用户：`~/.pi/agent/subagents/agents/**/*.md`
  - 项目：`<cwd>/.pi/subagents/agents/**/*.md`
- 可选兼容（阶段 3，只读导入，字段做映射并忽略无法映射项）：Claude Code `.claude/agents/*.md` + `~/.claude/agents/*.md`；Codex `.codex/agents/*.toml` + `~/.codex/agents/*.toml`。
- 优先级：项目 > 用户 > 兼容来源；同名高优先级胜出，与 nicobailon 一致的方向。

建议暂不做 `cwd` 隐式覆盖：cwd 关乎文件权限边界与调用方意图，继续由显式参数决定；确实需要时再加。

### 3.2 创建与解析

`agent_create({name, cwd, profile?, model?, thinking?, tools?, skills?, message?})`

- 解析顺序：**显式参数 > profile > 调用者快照**。解析结果在创建时写入 `AgentRecord` 快照，之后不可改（沿用现有不变量）。
- `model`/`thinking` 仍走现有 observed metadata 校验，不需要新机制。
- `tools` 语义：作为**非 agent 工具**的 allowlist 传给子进程 `--tools`；八个 `agent_*` 协作工具**固定并入**（协作能力不应被某个角色静默关掉）。若不接受固定并入，就明确允许 profile 关闭并在 README 说明代价。
- `skills`：在“正常发现全部环境 skills”之上追加 `--skill`。若希望严格只加载 profile 指定的 skills，则需要 `--no-skills` + 显式列表，这是更严格但也更容易让子 Agent 缺能力的选项，列为待定。
- `promptMode`：`append`（默认，安全）或 `replace`（对齐 Claude Code 的“body 即系统提示”）。`replace` 有丢掉 Pi 默认提示导致工具使用退化的风险，应由 profile 作者显式选择。

### 3.3 身份与识别

- 身份块：设置 profile 时追加第三行 `Agent Profile: <name>`；未设置时**保持现有两行不变**，不破坏已有不变量。
- 展示：`agentSummary` 增加 `profile` 名；`agent_status` 返回 profile 快照；`/agents` TUI 显示 profile。
- 让模型能选择：新增只读工具 `agent_profiles()`，列出可用 profile 的 `name`/`description`/默认 model/thinking/来源（**不含完整 prompt**），对应 Claude Code 的 description 驱动委派。它只做列举，不自动创建 Agent。
- 持久化：`AgentRecord` 增加可选 `profile: {name, source?, description?, prompt?, promptMode, tools?, skills?}`，prompt 有界（如 ≤16KB）。这样 **resume 用创建时快照，不依赖 profile 文件仍然存在或未被修改**。`decodeAgentRecord` 忽略未知字段，旧 reader 仍能读；是否升 envelope version 是实现细节（倾向保持 v2 + 可选字段，除非要强校验版本）。
- 外部可读：`agent_read`/历史里没有 profile 概念，身份仍以 ID 为准；profile 是配置标签，不是新身份类型。

### 3.4 边界与不变量

- profile 是上下文与配置，**不是权限边界、不是沙箱、不是审批**；子进程仍按宿主用户权限运行。
- 不引入 task/DAG/结果状态机、自动委派、workflow 脚本。
- 不改变 parent/child 关系、消息路由、消息/Agent 上限。
- profile 解析结果仍在创建时快照；后续 `agent_config` 只允许严格祖先修改后代的 model/thinking，不重读 profile 文件，也不引入 assign。
- README/requirements 里“不建立角色框架”的表述需要相应调整——**这是产品范围变更，需要你确认。**

## 4. 分阶段实施与验证

阶段 1（最小可用）
- profile 解析 + 优先级 + `agent_create.profile` + `AgentRecord.profile` 快照 + 身份第三行 + list/status 展示。
- 确定性测试：优先级、显式参数覆盖、未知/非法 profile 拒绝、快照固定、resume 不重读文件、旧记录无 profile 仍可读。

阶段 2（能力生效与发现）
- `tools`→`--tools`、`skills`→`--skill` 真正生效；`agent_profiles` 工具；`/agents` 展示。
- 测试：profile 限定的工具范围确实生效且 `agent_*` 仍可用；skills 生效；未设置 profile 时行为与现在完全一致（回归）。

阶段 3（可选兼容）
- 只读导入 Claude Code `.claude/agents`、Codex `.codex/agents`；字段映射与忽略规则明确记录。
- 真实模型验证仍只 Luna/high、最多三主体，覆盖一次“按 profile 创建并识别”的协作；不因新增功能放宽既有验证约束。

## 5. 最终决策与实现

用户确认与后续修正：

1. `agent_create` 增加 `profile` 参数，**但 `name` 始终必填且不由 profile 提供**，因为同一 profile 可能创建多个 Agent。
2. **不自定义、也不扫 Claude/Codex 目录**：只扫 Pi 自己的资源目录（项目 `CONFIG_DIR_NAME/agents` 与向 git root 逐级向上的 `.agents/agents`，用户 `getAgentDir()/agents` 与 `~/.agents/agents`），格式为标准 agent markdown（frontmatter + body）。目录解析重用 Pi 导出的 `getAgentDir()` 与 `CONFIG_DIR_NAME`，因此跟随 `PI_CODING_AGENT_DIR`；Pi 没有 agents 资源加载器，frontmatter 仍自行解析。
3. **只适配 name（仅作选择键）/model/thinking/prompt**，其余字段忽略。
4. 提供只读 `agent_profiles`，只返回元信息（name/description/model/thinking，不含 prompt），模型自行选择；`profile` 可选，不传即当前默认行为。
5. `agent_*` 协作工具不因 profile 被关闭。
6. 覆盖语义：显式参数 > profile > 调用者/父快照；`message` 不是覆盖，而是追加的初始任务消息，不替换 profile 提示。

实现落点：

- `src/core/profiles.ts`：markdown frontmatter 解析、Pi 目录发现（项目 `.pi`/祖先 `.agents` > 用户 `.pi`/`.agents`）、`createAgentProfileCatalog`。
- `AgentRecord`/`AgentCreateInput` 增加可选 `profile: {name, prompt?}` 快照；`decodeAgentRecord` 校验并保留；`agentSummary` 输出 profile 名。
- `createChild` 统一解析 model/thinking/prompt：显式参数 > profile > 调用者/父快照；model 仅在 `provider/id` 时生效，thinking 仅在 Pi 支持的级别时生效，prompt 上限 32 KiB，超限拒绝创建；name 直接取自参数。
- child 启动时先注入固定的 own/parent 身份与 bundled coordination Skill 引导，再追加可选的 `Agent Profile: <name>` 与 profile prompt。内容写入 `<childSessionFile>.system.md` 并作为 `--append-system-prompt` 注入基础系统提示（消息驱动回合不触发 `before_agent_start`），root 仍每回合 `before_agent_start`；`message` 仍作为初始用户消息发送。
- 真实模型验证 PASS（Luna/high，root + 1 child）：`agent_profiles` 元信息、profile 快照、系统提示注入、模型按 profile 行为（PURPLE）、全树退出 18 ms；见 [validation/profiles.md](../validation/profiles.md)。
- 新增 `agent_profiles` 工具（根与子进程都可调用，子进程经 bridge `child_action: profiles` 回到根解析）。
- 确定性测试：`test/profiles.test.ts`、`test/child-profile.test.ts`、`test/extension-routing.test.ts` 与 `test/fork-extension.test.ts` 的 profile 用例。

与 Claude Code 的偏差：prompt 采用 **append** 而非 replace（避免丢掉 Pi 默认系统提示导致工具退化）；不提供 cwd；`/agents` 详情仅在展开时显示 `Profile: <name>`。

## 6. 保留的边界

- profile 仍是配置而非权限/沙箱边界。
- profile 文件变更不影响既有 Agent；新建才重新解析。
- frontmatter 的 tools、permissions、hooks、MCP 等字段不生效，也不会出现在查询结果里。
