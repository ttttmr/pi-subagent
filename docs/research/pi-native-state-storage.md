# Pi 原生扩展状态存储研究

> 研究对象：本机已安装的 `@earendil-works/pi-coding-agent` **0.85.1**。本文只记录原生 API、已读源码和拟议适配；本次没有运行测试、运行时实验或 fsync/崩溃耐久性验证。

## 结论摘要

1. `pi.appendEntry(customType, data)` 是适合保存扩展状态的原生入口。它生成一个 `type: "custom"` 的 JSONL 会话条目，挂在当前 leaf 下，不进入 LLM context；重载时可从 `SessionManager.getEntries()` 扫描并重建内存状态。
2. Pi 会话本身是带 `id`/`parentId` 的追加式树。`getEntries()` 返回整个物理会话（不含 header），`getBranch()` 只返回当前 leaf 的祖先链；二者不能混为一谈。
3. 分支、fork 和 compaction 不会把旧条目从原 JSONL 中删除，但会改变“当前有效 context”。需要恢复全部 Agent 关系时，应读取完整的协调器会话，而不能只读取 `buildContextEntries()`。
4. 原生 JSONL 写入**不能被称为 crash-safe durable message ledger**：源码使用 `appendFileSync`/`writeFileSync`，没有 `fsync`、事务、校验和、并发锁或提交/确认 API；新会话在第一个 assistant 消息出现前还可能延迟创建文件。
5. 对当前第一阶段，推荐先使用“协调器 Pi 会话中的 custom entries + 每个 Agent 的原生 Pi child session”，配合单写者和显式恢复协议；暂不需要独立关系数据库。若未来要求跨进程事务、租约/锁、复杂索引、强耐久的消息账本或高并发，再引入独立存储。
6. “恢复全部 Agent 关系但不自动启动”与“向停止 Agent 发送 MESSAGE 时懒启动同一 Agent/会话”不是 Pi 原生语义，而是协调器层协议，必须自行实现并测试。原生 `parentSession` 只是会话文件的来源/父文件元数据，不是进程存活或自动启动关系。

## 证据范围和版本差异

本报告主要依据以下已安装文件：

- `.../@earendil-works/pi-coding-agent/package.json`：版本 0.85.1。
- `dist/core/extensions/types.d.ts`：扩展 API 类型。
- `dist/core/agent-session.js`：扩展 API 到 `SessionManager` 的绑定。
- `dist/core/session-manager.js`/`.d.ts`：实际会话读取、树、写入、compaction 和 fork 实现。
- `docs/extensions.md`、`docs/session-format.md`、`docs/compaction.md`、`docs/sessions.md` 及官方示例。

已安装文档的 `session-format.md` 描述了某些较新的 `retainedTail` 形式，但已安装 0.85.1 的 `CompactionEntry` 类型和 `session-manager.js` 的 context 构建仍以 `firstKeptEntryId` 为核心，也没有在 `sessionEntryToContextMessages()` 中处理 `retainedTail`。因此实现不得仅依据文档中的较新字段；要支持该字段，应先确认实际运行版本的源码和类型。

## 1. `pi.appendEntry` 与自定义条目

### 1.1 API 语义

扩展类型声明为：

```ts
appendEntry<T = unknown>(customType: string, data?: T): void;
```

它没有返回 entry id，也没有返回 `accepted`、`written` 或 `durable` 状态。官方说明明确指出 custom entry 用于扩展状态持久化，且“不发送给 LLM”。可通过 `registerEntryRenderer(customType, renderer)` 在交互式 TUI 中显示。

实际绑定在 `dist/core/agent-session.js:2029-2035`：Pi 调用
`sessionManager.appendCustomEntry(customType, data)`，取得内部 entry 后发出内部的 `entry_appended` 事件；这个内部 id 不会作为 `pi.appendEntry()` 的返回值暴露给扩展。

`SessionManager.appendCustomEntry()`（`session-manager.js:834-846`）创建形如：

```json
{
  "type": "custom",
  "customType": "agent-registry",
  "data": {"schemaVersion": 1},
  "id": "8-char-id",
  "parentId": "previous-entry-id-or-null",
  "timestamp": "ISO-8601"
}
```

之后它会：

1. 放入内存 `fileEntries`；
2. 写入 `byId` 索引；
3. 将 leaf 移到该 custom entry；
4. 调用内部 `_persist()`。

因此 custom entry 是会话树节点，不是一个脱离会话树的键值表。

### 1.2 恢复方式

官方扩展例子在 `session_start` 中遍历：

```ts
for (const entry of ctx.sessionManager.getEntries()) {
  if (entry.type === "custom" && entry.customType === "my-state") {
    // 从 entry.data 重建状态
  }
}
```

`getEntries()` 的源码注释和实现（`session-manager.js:990-997`）说明它返回所有条目、不含 session header，并返回浅拷贝；custom entry 仍包含在内。恢复全部协调器关系时，应使用完整的 `getEntries()`，并按自定义 schema 的版本、Agent ID 和序号重放或读取最新快照。

`getBranch(fromId?)`（`session-manager.js:953-968`）则只沿 `parentId` 从指定 entry/当前 leaf 回溯到根。它适合恢复“当前分支相关”的状态，不适合单独恢复已经存在于其他分支的全部 Agent 关系。

### 1.3 `custom` 与 `custom_message` 的区别

- `type: "custom"`：`data` 是扩展私有状态；`sessionEntryToContextMessages()` 对它返回空数组，所以不进入 LLM context。
- `type: "custom_message"`：由 `appendCustomMessageEntry()` 创建，会被转成 custom message 并进入 LLM context；`details` 只是附加元数据。

Agent 注册表、生命周期状态、投递证据等控制面状态不应使用 `custom_message` 伪装成对话内容。需要模型看到的信息才使用 custom message 或普通消息。

### 1.4 状态组织建议

建议定义稳定的 `customType`，并让 `data` 至少包含：

- `schemaVersion`；
- `eventId` 或单调序号；
- `agentId`、`sessionFile`、`parentAgentId`；
- desired lifecycle（例如 `active`、`stopped`、`closed`）；Task 的取消单独记录，不把 Agent 标成 `cancelled`；
- 必要的 `accepted`、`delivered`、`responded`、`agent_settled` 证据字段。

若采用“事件重放”，必须定义重复事件、未知状态和损坏尾行的处理；若采用“快照”，应周期性追加完整关系快照而不是只依赖大量增量记录。无论哪种方式，都不能把 `appendEntry` 的正常返回当作 fsync 后的 durable ack。

对于明显属于某一对话分支的工具状态，Pi 官方 `todo.ts` 示例更推荐把状态放在 tool result `details`，并在 `session_start`/`session_tree` 中沿 `getBranch()` 重建。协调器的全局 Agent 注册表则应采用单独、单写者的协调器会话策略，避免把分支导航误认为全局关系更新。

## 2. SessionManager 的读取、写入和可靠性

### 2.1 存储格式

默认路径为：

```text
~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<uuid>.jsonl
```

第一行是 session header；其余行是树节点。当前安装版本的 `CURRENT_SESSION_VERSION` 为 3。旧版本在加载时迁移；迁移后源码会重写文件。

`loadEntriesFromFile()`（`session-manager.js:272-320`）逐块读取 JSONL：

- 可解析的行加入 entries；
- 空行和 malformed JSON 行被跳过；
- 首个解析条目必须是合法 session header，否则返回空列表；
- 若最后有无换行的合法尾部内容，会追加一个换行修复物理文件。

这说明加载器具有容错行为，但不是完整性验证器：损坏行可能被静默跳过，且没有 checksum、长度校验或外部提交记录。

### 2.2 写入路径

`SessionManager._persist()`（`session-manager.js:739-768`）的关键行为：

- 非持久化 session（`inMemory()`）不写文件；
- 若当前还没有 assistant message，且 `flushed` 为 false，追加条目只留在内存中，等待 assistant 到达时一次性写入；
- 一旦有 assistant message 且尚未 flush，使用 `openSync(..., "wx")` 和多次 `writeFileSync()` 写入全部 entries；
- 已 flush 后，使用 `appendFileSync()` 追加一行。

`_rewriteFile()`（迁移、某些 session 切换和 fork/branch 路径使用）同样是 `openSync(..., "w")` 加 `writeFileSync()`，最后只 `closeSync()`。源码导入和调用中没有 `fsync`/`fdatasync`。

所以可以得到的准确结论是：

- 调用是同步文件 API，成功返回时数据已交给操作系统文件写入 API；
- 失败可能以同步异常表现出来，但公共扩展 API 仍是 `void`，没有结构化写入结果；
- 没有证据表明数据已经落到稳定介质；
- 新会话中第一个 assistant 到达前，custom entry 甚至可能只存在于内存；
- 这不是具备事务、强 durable ack、exactly-once 或并发提交语义的消息账本。

当前设计因此必须把状态明确分成 `accepted` 与 `durable`/`delivered` 等不同层次；原生 `appendEntry()` 最多直接支持“协调器已接受并追加到 Pi 内存/写入路径”的步骤，不能单独证明下游消息已交付或 Agent 已处理。

### 2.3 可用 SessionManager 模式

原生类型声明提供：

- `SessionManager.create(cwd, sessionDir?, options?)`：创建持久会话；
- `open(path, sessionDir?, cwdOverride?)`：打开指定文件；
- `continueRecent(cwd, sessionDir?)`：继续最近会话；
- `inMemory(cwd?, options?, entries?)`：不写文件；
- `forkFrom(sourcePath, targetCwd, sessionDir?, options?)`：将源会话复制到新会话文件。

打开已存在文件会加载 entries、建立 id 索引并恢复 leaf；不存在的显式路径会先建立内存 header，后续按 `_persist()` 规则写出。`isPersisted()` 只表示是否选择持久化模式，不表示已 fsync 或已具备完整性证明。

## 3. 恢复、分支、fork 与 compaction

### 3.1 恢复时机

扩展的 `session_start` 会在 session 启动、加载或 reload 时触发；异步扩展 factory 完成后才进入 `session_start`。因此协调器可以在 `session_start`：

1. 扫描协调器 session 的完整 custom entries；
2. 构建全部 Agent 的内存关系图；
3. 校验每个 Agent 的原生 child session 路径和 schema；
4. 将状态恢复为“可寻址但未运行”。

Pi 不会因为加载 custom entries 或 `parentSession` 就自动启动 Agent 子进程。恢复关系和启动运行时必须保持两个独立步骤。

### 3.2 分支

`branch(id)`（`session-manager.js:1044-1054`）只移动 leaf，不修改或删除既有 entry；后续 append 创建所选 entry 的子节点。`getEntries()` 仍可看到整棵物理树，`getBranch()` 只看当前选中路径。

这会产生一个设计边界：如果协调器的 Agent 注册表需要跨 branch 全局唯一，不能把“当前 leaf 的祖先链”当作全部事实来源。应当：

- 禁止协调器会话随意用 `/tree` 产生语义上的全局分叉，或
- 为每个状态记录增加序号/epoch 并定义权威分支，或
- 把关系快照固定在单写者协调器会话并在实现中明确 branch policy。

### 3.3 fork 与独立 child session

`createBranchedSession()` 会把指定 leaf 的路径复制到新文件，并重链 parent id；路径上的 custom entries 会保留。`forkFrom()` 写入新 header 后复制源文件的所有非 header 条目。

原生 session header 的 `parentSession` 只记录父 session 文件路径，适合审计 fork 来源，但不等于：

- Agent parent/child 的运行时关系；
- 父进程必须存活；
- 子进程崩溃后 Pi 自动重启；
- MESSAGE 的路由或权限。

因此每个 Agent 的 child session 应额外持有协调器定义的 `agentId`、父 Agent ID、根协调器 session ID 和版本信息；不能只依赖 `parentSession`。

### 3.4 Compaction

已安装 `buildContextEntries()`（`session-manager.js:190-225`）的行为是：

1. 沿当前 leaf 构建 path；
2. 找到 path 中最后一个 compaction entry；
3. 先放入 compaction summary；
4. 从 `firstKeptEntryId` 开始保留到 compaction 前的条目；
5. 再保留 compaction 后的条目；
6. 较旧的已总结部分不再进入 active context。

`sessionEntryToContextMessages()`（`session-manager.js:153-188`）把普通 message、custom message、branch summary、compaction 转为 LLM 消息；普通 `custom` 返回空数组。因此：

- custom entry 仍会保存在物理 JSONL、`getEntries()` 和相关树结构中；
- 它不会因为不在 LLM context 中而自动丢失；
- 但用 `buildContextEntries()` 恢复状态时，旧 compaction 边界前的 custom entry 可能不在结果中；
- 需要完整恢复关系时使用 `getEntries()`，需要当前分支状态时使用 `getBranch()`，不要使用面向 LLM 的 `buildSessionContext()` 作为持久状态数据库。

Compaction 本身是追加一个 compaction entry，不是删除历史文件。扩展可以通过 `session_before_compact` 提供自定义 summary，也可以在 `session_compact`/`session_compact_failed` 观察结果；这些 hook 只解决上下文压缩，不提供协调器状态的事务提交。

## 4. 当前项目所需生命周期语义的适配

以下是项目语义，不是 Pi 已有保证。

### 4.1 启动恢复：恢复关系，不自动启动

启动协调器时：

- 读取完整 root/coordinator session；
- 恢复所有 Agent 的 ID、父子关系、同一 session 文件、desired state、最近证据和未知状态；
- 不启动任何已停止 Agent；
- 不把“session 文件存在”解释为“Agent 正在运行”；
- 不把上次 `session_shutdown` 解释为所有子树都已完成清理。

若某关系记录不完整、尾行损坏或状态冲突，应保留 `unknown` 并报告，而不是猜测为 stopped 或自动重启。

### 4.2 向停止 Agent MESSAGE：同一身份/同一会话的懒启动

协调器处理 MESSAGE 时：

1. 以稳定 `agentId` 查找关系记录；
2. 若状态为可懒启动的 `stopped`，定位该 Agent 的原生 Pi session 文件；
3. 先确保其父 Agent 链按要求存活，再逐层启动目标；
4. 重开同一个 Agent/session，而不是创建替代身份或新会话；
5. 记录 `accepted`、`delivered`、响应和 `agent_settled` 等分离证据；
6. 若为显式 `closed`，默认拒绝普通 MESSAGE 自动重开并返回明确原因；Task 的取消不改变 Agent 生命周期；
7. 若状态为 `unknown` 或 session 文件校验失败，不隐式重启，进入错误/人工恢复路径。

“父链逐层存活”是协调器的路由和生命周期规则。Pi 的 `parentSession` 字段不能替代这个规则。

### 4.3 显式关闭、取消与恢复

需要持久化终态区分至少：

- `stopped`：可被 MESSAGE 懒启动，并记录是 parent-exit、正常停止或其他原因；
- `closed`：明确关闭，不因普通 MESSAGE 自动重开；
- Task 的 `cancelled`：只表示该 Task 被取消，不把 Agent 变成 cancelled/closed，也不阻止未来 MESSAGE；
- `unknown`：证据不足，不猜测；
- 可选的 `starting`/`running`/`settling`：运行时观测状态。

`session_shutdown` 可用于正常清理和追加状态，但 SIGKILL、父进程崩溃和机器掉电不保证触发它。因此恢复协议必须依靠持久状态和下次启动扫描，不能只依靠 shutdown hook。

## 5. 是否需要独立关系存储

### 第一阶段建议：不引入

在以下约束下，原生 Pi 存储足够作为第一版实现基础：

- 一个协调器对 root session 单写；
- Agent 数量和事件量有界；
- 关系主要按 `agentId`/session path 恢复，不需要任意 SQL 查询；
- 不要求多个进程同时对同一关系做事务更新；
- 将 JSONL 明确定位为恢复日志/状态记录，而非强 durable message ledger；
- Pi RPC、Unix socket、生命周期清理和投递证据由协调器另外实现。

推荐形态是：

```text
root Pi session custom entries
  ├─ Agent registry / parent-child relation / desired lifecycle
  ├─ schema version / event sequence / recovery evidence
  └─ one writer

per-Agent native Pi child session
  └─ that Agent's conversation and branch history
```

这样可以保留 Pi 原生 resume、tree、fork、compaction 和 TUI 展示能力，同时不把对话内容和关系索引重复存进另一套数据库。

### 只有出现以下明确需求时才保留独立存储

独立关系存储（关系数据库或其他经过设计的 durable store）应由具体需求触发，而不是预先添加：

- 多个协调器/进程并发写同一 Agent 图；
- 需要关系、租约、超时、父链和消息状态的原子多行事务；
- 需要高频查询、索引、分页、历史审计或跨 root/session 的全局视图；
- 需要可靠 lease/fencing、并发抢占和恢复中的 owner 选举；
- 需要可证明的 durable commit、崩溃恢复、去重/幂等和消息账本语义；
- JSONL 体积或 compaction 重写成本已成为实际瓶颈；
- 多机/远程协调或独立备份/复制成为要求。

在这些需求尚未被确认前，引入关系数据库会增加部署、权限、迁移和一致性边界，却不能自动解决 Pi child 生命周期或 native RPC 的问题。

## 6. 实施前必须保留的未知和验收项

本文没有声称以下能力已被运行时验证：

- `appendEntry` 在异常、进程崩溃、掉电时的实际数据边界；
- 操作系统页缓存和文件系统上的真实落盘时机；
- 多进程同时写一个 Pi JSONL 文件时的行为；
- 三层 Agent manager 的父链启动/关闭和 busy-tool shutdown；
- create/close、MESSAGE/close 等竞态；
- 任意父进程退出后所有 descendants 均已退出；
- Pi 原生实现是否保证某个具体版本的额外 compaction 字段。

后续实现必须把这些作为具体验收 oracle：读取并校验完整状态、区分 accepted/delivered/responded/settled、验证显式 close/cancel 不自动重开、验证 MESSAGE 只懒启动同一身份/会话，并在生命周期 oracle 失败时停止报告具体失败，不得以“best effort”替代严格要求。

## 参考

- Pi 扩展文档：已安装的 `@earendil-works/pi-coding-agent` 0.85.1 包内 `docs/extensions.md`，`pi.appendEntry` 约第 1471 行，State Management 约第 1879 行，session events 约第 393 行起。
- Pi session format：同安装目录 `docs/session-format.md`，CustomEntry、Tree Structure、Context Building、SessionManager API 章节。
- Pi compaction：同安装目录 `docs/compaction.md`。
- Pi sessions：同安装目录 `docs/sessions.md`。
- 实际类型：同安装目录 `dist/core/extensions/types.d.ts:906-985`、`dist/core/session-manager.d.ts:1-140,184-342`。
- 实际实现：同安装目录 `dist/core/agent-session.js:2029-2035`、`dist/core/session-manager.js:153-225,272-320,586-768,834-968,1044-1199`。
- 官方示例：同安装目录 `examples/extensions/todo.ts`、`examples/extensions/entry-renderer.ts`。
