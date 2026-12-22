# 原生 session 对齐实施计划

状态：用户已批准实施（“做”），已实现并完成一轮独立 subagent 评审与修正（见下）。验证：`npm run typecheck` 通过；`npm test` 连续 4 次 161/161 通过（含新增 `test/native-session.test.ts` 5 项，以及真实 pi 的 `child-runtime` / `native-owner` / `native-root-gate`）；另用真实旧 child 文件（header id ≠ agentId）直接验证 `ensureChildSessionFile` 不再拒绝；`npm run validate:actual` 已通过（openai-codex/gpt-5.6-luna，assistant oracle `ACTUAL_MODEL_OK`）。

## 目标

让子会话在存储与 ID 上回归 Pi 原生形态，同时保留本插件的树模型：

1. child session 与 root 同目录（Pi 默认 session 目录），不再用 `pi-subagent/` 子目录；接受子会话出现在 `/resume` 与 `pi -c` 中。
2. child native session 名统一为 `subagent: <agentName>`，在 `/resume` 列表里可直接辨认。
3. child session header 的 `parentSession` 指向直接父 Agent 的 session 文件，`/resume` 里子会话缩进挂在父会话下。
4. ID 对齐：child `agentId` == 该 child 的 Pi session id；root `agentId` == root Pi session id（去掉 `root_` 前缀）。
5. 不改对话内容、消息投递、生命周期、工具合同与身份块格式。

## 已确认的决策

- 接受 `pi -c` 可能恢复到某个子会话。
- session 名加 `subagent:` 前缀；`AgentRecord.name` 保持原名不变（工具、UI、身份块沿用原名）。
- root 前缀全部去掉，root `agentId` 就取 Pi 原始 session id。
- 既有会话不迁移回写；旧记录保持旧形态可读。

## 设计

### 1. 存储位置

`src/extension.ts` `createChild` 里 `childSessionFile` 改为：

不再自己拼路径与 id：`createChild` 用 Pi 的 `SessionManager` 创建 child session。

```ts
const session = SessionManager.create(childCwd, ctx.sessionManager.getSessionDir(), { parentSession: parent.childSessionFile });
const childSessionFile = session.getSessionFile()!;
const agentId = session.getSessionId();
writeFileSync(childSessionFile, `${JSON.stringify(session.getHeader())}\n`, { flag: "wx" });
```

- Pi 负责生成 id（`uuidv7()`，与 root session id 同源）和文件名（`<timestamp>_<sessionId>.jsonl`），无任何插件前缀。
- `SessionManager` 从 `@earendil-works/pi-coding-agent` 值导入（官方 extension 示例同样这么做）。
- `SessionManager.create` 只构造 header、不写盘；因此我们负责把 `getHeader()` 落盘，否则 child 打开不存在的路径会自己生成一个新 id，破坏对齐。
- 不再创建/使用 `pi-subagent/` 子目录。
- `<child>.system.md`（`childSystemPromptFile`）随之落在同一目录；Pi 的 session 发现只收 `.jsonl`，不受影响。

### 2. header 与 parentSession

header 由 Pi 的 `SessionManager.create` 构造（见上），我们只把它写盘，然后照旧用 `--session <childSessionFile>` 启动：

```json
{"type":"session","version":<CURRENT_SESSION_VERSION>,"id":"<uuidv7>","timestamp":"<iso>","cwd":"<childCwd>","parentSession":"<parent.childSessionFile>"}
```

- 字段全部由 Pi 生成，版本与时间戳天然正确（`SessionInfo.created` 取 header.timestamp）。
- 写入用 `flag: "wx"`，已存在则跳过（幂等，不覆盖历史）。
- 与 Pi 写入不冲突：`_setSessionFile` 打开已存在且非空的文件后置 `flushed = true`，Pi 走 `appendFileSync`，不会触发 `_persist` 里 `openSync(path, "wx")` 的 EEXIST。前提是 header 是首行、文件非空。
- 直接父 Agent 的 session 文件即 `parent.childSessionFile`：root 直接子代指向 root session 文件；嵌套子代指向其父 Agent 的 session 文件，形成与 Agent 树一致的嵌套。
- Pi `SessionManager.open` 从 header 读回 `id`、`cwd`、`parentSession`，因此 child session id 就是 `agentId`。

### 3. session 名

新增共享 helper（放 `src/tool-contract.ts`）：

```ts
export function childSessionName(agentName: string): string { return `subagent: ${agentName}`; }
```

- `src/child-extension.ts` 的 `session_start` 改为 `pi.setSessionName(childSessionName(name))`，`name` 是环境变量里的纯名。
- `src/rpc/agent-runtime.ts` 的 `PI_SUBAGENT_NAME_METADATA_MISMATCH` 校验改用同一 helper（`data.sessionName !== childSessionName(agent.name)`），不 parse 字符串。
- 两个命名空间分开，不做注入/剥离：`AgentRecord.name` 始终是纯名（注册表权威），只有 Pi 的 native session name 带 `subagent: ` 前缀；`agent_list` / 身份 / 消息全部读 `AgentRecord.name`，天然无前缀。
- `agent_create` 不向 `name` 写前缀；前缀只由 child 在设置 native session name 时施加。
- 既有 `test/native-fast-path.test.ts`、`test/turn-error.test.ts` 的 fake `get_state` 需把 `sessionName` 改成 `childSessionName(agent.name)`。

### 4. ID 对齐

**child**：`createChild` 用 `SessionManager.create` 建会话（见第 1 节）：

- `agentId` 直接取 `session.getSessionId()`，即 Pi 的 uuidv7；不再有 `agent_` / `sub_` 前缀，也不再经 `IdFactory`。
- 该 id 同时用作 session id、header `id`、文件名的一部分。
- 结果：child `agentId` == child session id，形态与 root 完全一致；区分 root/child 只靠 `subagent:` 名与 `parentSession`。
- `StateCore.createRecord` 里 `ids.next("agent")` 的默认前缀保留，只影响未显式传 id 的库内调用，extension 不再用它生成 child id。

**root**：

- `src/extension.ts` 的 `rootAgentId` 不再拼 `root_` 前缀。
- 兼容旧记录：manager 构造（含 restore）之后，取注册表内唯一 root 记录的 `agentId`；没有则用 `recordedRoot ?? sessionView.getSessionId()`。这样新会话 = Pi session id，旧会话沿用旧的 `root_...` id，不会产生第二个 root。
- 涉及 `session_start` 与 readOnlyFork 两条分支：都改为 manager 建好后再定 `rootAgentId`。

### 5. 手动 resume 子会话的保护

子会话现在可被 `/resume` 或 `pi -c` 直接打开。此时没有 `PI_SUBAGENT_*` 环境变量，root 入口会把它当成新 root 并尝试接管，可能与真正的 root 同时写同一 session 文件。

保护：root 入口在 `session_start` 读 `ctx.sessionManager.getHeader()?.parentSession`；若存在（说明这是一个子会话），跳过 owner/bridge/manager 初始化，只 attach 只读视图；工具调用因无 runtime 抛 `PI_SUBAGENT_SESSION_NOT_STARTED`。（注：后续已由 [design.md](design.md) 中的显式子会话标记与兼容检查方案取代，不再仅凭 `parentSession` 拦截普通 fork / worktree 迁移。）

## 步骤 → 验证

1. 存储与 header：改 `createChild` 的路径与预写 header → 新增 native 测试：child session 落在 root sessionDir、header `id`/`cwd`/`parentSession` 正确、同 id 重开不覆盖。
2. session 名：helper + child-extension + runtime 校验 → 更新 `test/native-fast-path.test.ts`、`test/turn-error.test.ts` 的 fake `sessionName`；断言 `subagent: <name>` 通过校验、旧名不通过。
3. ID 对齐：`SessionManager.create` + `createChild` + root 派生 → core/extension 测试：新 root id == session id；旧 `root_...` 恢复后沿用旧 id 且仍只有一个 root；child agentId == `session.getSessionId()` 且 == 写入 header 的 id。
4. resume 保护：parentSession guard → 测试带 `parentSession` 的 session 打开时不建树、不取 owner。
5. 回归：`npm run typecheck`、全量 `node --test`、`native-owner` / `native-root-gate` 端到端；必要时用真实 pi 手动确认 `/resume` 里子会话缩进与 `-c` 行为。
6. 文档同步：`docs/design.md`（存储位置段）、`README.md`（session/resume 相关段）、`docs/requirements.md`（如涉及 id/存储的表述）。

## 风险与边界

- `pi -c` 可能恢复到子会话：已接受。
- 子会话手动 resume 双写：由第 5 步 guard 降低，但用户主动在重开的子会话里继续对话仍可能与原 root 同时追加，只能降低不能根除。
- `/resume` 可删除子会话：Pi 只拦“当前活动 session”，不检查是否还有活着的子进程；删除仍在写入的子会话文件后，子进程下一次 append 会重建出无 header 的文件。属新引入风险，需在文档中提示用户不要删除活动子会话。
- 旧 child session 仍是旧文件名/旧 id，不做回写迁移；`childSessionFile` 仍是权威路径。
- `parentSession` 原意是 fork/clone 血统，本方案复用为 subagent 父子；纯只读元数据，无其他行为依赖。
- child 不允许切换 session（`new_session`/fork 无触发点）；若未来引入，`agentId == sessionId` 需要重新评估。
- child id 形态：不再加前缀，完全用 Pi 的 `uuidv7` session id（已确认）；root id 也保持 Pi 原始值。列表里用 `subagent:` 名与 `parentSession` 区分，不靠文件名。

## 评审修正

独立 subagent 按 `check` skill 审了本轮改动，修正如下：

- HIGH：`ensureChildSessionFile` 曾要求 header id == agentId，会让改动前的旧 child（header id 是旧代码下 Pi 自己生成的 session id，与 `agentId` 不等）永远无法启动。已改为只校验首行是合法 header（路径权威）；`test/native-session.test.ts` 增加旧 header 不被拒绝的回归断言。该条与风险段“`childSessionFile` 仍是权威路径”的既有约定一致。
- MEDIUM：真实 pi guard 测试从 pi-subagent 子会话里运行时继承 `PI_SUBAGENT_*`，被 spawn 的 root 入口会提前 return，断言变成空跑；且它在全量并发下偶发卡到超时。已改为在 extension harness 上直接驱动 `session_start` 的确定性测试（不 spawn 真 pi），断言不 notify 之外的副作用：不取 owner、不建 bridge、不写注册表，且工具报 `PI_SUBAGENT_SESSION_NOT_STARTED`。
- LOW：guard/no-file 分支下 `rootAgentId` 为空，`before_agent_start` 会注入空白身份块；已改为仅在 `rootAgentId` 非空时追加。
- advisory：`createChild` 失败清理的 `rmSync` 包一层 try/catch，避免掩盖原始错误。
- LOW（已由 [design.md](design.md) 取代）：原 `parentSession` guard 会误杀原生 fork/clone 及 worktree 迁移 session；现已改为显式子会话标记 + 旧子会话兼容检查。

## 授权边界

直接在 pi-subagent 项目开发，不委派实现/评审，不修改其它项目。提交、推送、发布与全局配置修改分别需要用户授权。测试只操作本轮拥有的会话，不删除旧证据。
