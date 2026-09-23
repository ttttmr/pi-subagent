# 跨会话 Agent fork

状态：已实现并提交；核心提交为 `3066f70`，GPT-6-Luna 实际验收通过。确定性/native 无模型测试 300/300 通过，独立复核发现的 compaction 保留工具调用边界问题已修复并通过回归。

## 已确认约定

- 历史发现由共享 `agent-history` skill 完成，不扩展 `agent_read` 或 `agent_list` 的跨会话权限。
- `agent_create({ name, forkId?, ... })` 接受完整历史 Agent / Pi session ID；来源不限于当前树。
- 创建新的 Agent/session ID，归属于当前调用者；来源记录仅用于追溯，不接管旧进程或旧树。
- 历史消息、system message、压缩 checkpoint 和工具结果保持原样。只在历史之后、初始任务之前追加身份变更说明，包含 `Your Agent ID` 和 `Parent Agent ID`，不注入 Root Session ID。
- 不恢复来源的队列、watchdog、连接和子树控制权。不全局替换历史 ID。
- 其余创建参数沿用现有语义；省略 message 时不启动模型回合。

## 实施步骤 → 验证

1. 在当前 session 目录及 Pi session 存储中解析完整 ID；兼容 registry 中旧 Agent ID 与 session ID 不同的路径记录 → 跨目录、缺失、歧义、旧 ID 的确定性测试。
2. 分配新原生 header，保留来源历史条目，追加身份说明和 provenance → 源文件不变、继承条目相等、父节点正确、fork 再次 fork、压缩/分支保留测试。
3. 接入 root/child 创建工具、bridge、AgentRecord 的持久化；核对 Pi 恢复和首次请求不会重写历史 → 类型检查、RPC/SDK 无模型测试。
4. 更新 README、coordination skill 和共享 history skill → 文档/skill 校验、维护 sync。
5. 全量确定性测试和独立 review。真实模型验收如执行，严格使用项目指定模型；不得把未执行的真实模型测试标记为通过。

## 验证结果

- `npm run typecheck`：通过。
- `npm test`：300/300 通过，无跳过（本轮重跑）。
- fork/profile 定向测试：15/15 通过，包含跨目录与旧 ID 解析、歧义/缺失、历史字节不变、分支/压缩保留、空闲创建、嵌套父关系、registry 隔离、失败清理、启动/恢复身份及快照缺失拒绝。
- `test/fork-request-context.test.ts`：真实 Pi SDK + 内存模拟模型，无网络；对普通历史及压缩 checkpoint 捕获首个模型请求，确认继承消息前缀相等、身份在新任务之前、session 仅追加。项目依赖和本机安装版 SDK 分别 2/2 通过；可用 `PI_FORK_TEST_SDK_ENTRY=<installed-sdk-file-url>` 选择后者。
- 独立复核的 compaction 边界修复复验：`test/fork-session.test.ts` 8/8 通过，无新增发现。
- 追加独立 subagent 全面 review：未发现可确认的 P0/P1 缺陷；类型检查、定向 15/15、全量重跑 290/290 通过。首次全量出现一次 child-runtime 20s timeout，单测及全量重跑均通过。剩余覆盖边界：尚无真实 Pi 子进程与 StateCore 冷恢复 fork 的组合测试；自定义 session 存储目录在声明扫描范围之外时无法仅凭 ID 发现；超过 64KiB 的 header 未覆盖，当前 ID 扫描可能漏检。
- 本轮进一步收紧 fork 查找：legacy registry 只流式读取 root session 的状态 entries，单行上限 1 MiB；磁盘 registry 路径必须是搜索目录中已枚举的 `.jsonl`，当前内存 Agent 记录仍保留自定义路径语义；畸形 `parentSession` 不再被当作 root。补充并通过过长行恢复、child/malformed-root 隔离、陈旧路径与歧义优先级、时间戳名与自定义名重复 ID、未完整 header 等测试。复核确认未发现其他具体安全问题。当前验证：`test/fork-session.test.ts` 18/18、`npm run typecheck`、`npm test` 300/300、`git diff --check` 均通过。
- `PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:fork`：真实模型验收通过，四个参与者均核验为 `openai-codex/gpt-5.6-luna / high`，无模型回退。旧 root/source 退出后，新 root 通过完整旧 ID 创建 fork；新任务未提供随机 finding，fork 从继承历史准确回忆，并向新 parent 报告正确的新 self/parent。历史 body 字节前缀、源文件不变、新树 registry 隔离、全部进程退出均通过。证据：`.local/implementation/actual-fork-2026-09-22T10-12-20.265Z/{result,events}.json`。不声明 provider 缓存命中。
- 追加 harness 只读复核后，补强源报告精确匹配/不泄露 finding、fork 恰好一次汇报、新连接及新进程 generation 断言；再次真实 Luna/high 验收通过。最新证据：`.local/implementation/actual-fork-2026-09-22T10-21-28.277Z/{result,events}.json`。
- 2026-09-23 使用 `openai-codex/gpt-6-luna` / high 重跑 `PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:fork`：PASS。真实 source root/child 退出后，fork root 通过完整旧 ID 创建新 child；child 准确报告历史随机 finding 与当前 self/parent ID，源文件保持不变、继承历史字节前缀相同、新树不注册旧 Agent，所有进程均退出。证据：`.local/implementation/actual-fork-2026-09-23T04-54-50.575Z/{result,events}.json`。
- 首轮真实测试因测试 root 继承当前 Agent 环境导致工具未加载而失败；测试脚本已隔离 root 的 `PI_SUBAGENT_*` 身份环境后重跑通过，未改动产品逻辑。
- 共享 history skill 已更新，维护测试 14/14 通过；`maintenance/manage.py sync` 因既有 checkout 落后远端及无关工作区差异阻塞，未修改这些无关内容。

## 边界

- fork 只快照已持久化的历史，不等待或中断来源。遇到不完整 JSONL、未配对的工具调用等不安全边界明确拒绝，不猜测补齐结果。
- 历史状态不等于当前运行状态；fork 不回滚共享文件系统。
- 保留原生历史及其分支，当前 leaf 决定继承的模型上下文；不复制来源 registry 到当前 owner 的状态端口。
- header 的 parentSession 指向新的直接父节点；独立 fork provenance 记录来源 session 和 leaf。
- 无新增全局数据库，无整树复制，无自动重放旧请求。不保证 provider 缓存命中。
