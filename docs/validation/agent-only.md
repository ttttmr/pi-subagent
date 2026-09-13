# Agent-only 验证与自审

批准范围已实现，并通过下列 macOS 验证；不是全平台或模型行为保证。旧 Task 版报告及 `.local/implementation/actual-tree-*` 保留为历史，不借用其 PASS 作为新版证据。

## 后续：英文模板统一

用户确认后，仅将运行时包装统一为 `Your Agent ID: ...` / `Parent Agent ID: ...` 和 `[From Agent ...]`；正文保持原样，旧原生会话不改写。工具/Skill 明确 followUp 等接收方回合结束，root 的 parent=null 时向用户交付。接口、消息路由、生命周期不变。

- `agent-english-typecheck.log`、`agent-english-tests.log`（均在 `.local/implementation/`）：类型检查及 76/76 测试 PASS；增加 null parent 与多语言正文保留断言。
- `.local/implementation/actual-agent-restore-2026-09-13T16-41-16.387Z/result.json`：Luna/high R/A/C 恢复、直连通信、新英文来信包装 PASS；原树退出 36 ms，恢复树退出 48 ms，所有受控 PID/identity 均已消失。
- 当前文档链接、实际验证脚本语法检查通过；原历史报告/日志保留原模板，不将其改写为新证据。下文 13 次运行汇总是此次措辞调整前的验收记录。

## 确定性与原生无模型

`npm run typecheck`、`npm test`：**76/76 PASS**，无 skipped。日志：`.local/implementation/agent-final-typecheck.log`、`.local/implementation/agent-final-tests.log`。

覆盖八工具/桥接合同、认证发送者、最小两行身份、创建/恢复/权限、持久化门与独占 owner、fork 只读、unknown 不重启、代次隔离、延迟回执、interrupt/start/close/suspend 竞态、持久化失败仍尝试全树退出，以及六类历史、追加状态游标、截断与结构化敏感键排除。

本轮自审修复：

- restored child 启动中遇到 suspend，旧判断可能把已停止 runtime 标成 open。manager 检查正在停止的代次；回归证明消息不投递、runtime close 一次、最终 stopped。
- 历史工具参数补深度与共享宽度预算，避免只有逐字段截断而整个条目仍无限膨胀。每项最多遍历 512 节点，字符串/键预算 32768 字符；深层、宽层回归均通过。

## 真实模型证据

全部实际主体使用 **`openai-codex/gpt-5.6-luna` / high**，逐模式串行，最多同时 R/A/C 三个；检查原生 assistant model/provider、runtime thinking 与 session name。没有 fallback，也没有委派实现/评审。

表中路径均相对 `.local/implementation/`，每个目录包含 `result.json`、`events.json` 与原生 session。

| 案例 | 证据目录 | 结果 |
| --- | --- | --- |
| 新 R→A→C，C 提问→A 回复→C 报告；普通 assistant 可读 | `actual-agent-ac-2026-09-13T16-06-49.586Z/` | PASS；正常全树退出 61 ms |
| 恢复后的 A/C 通信首轮 | `actual-agent-restore-2026-09-13T16-10-58.216Z/` | **FAIL**：恢复与同 ID 唤醒通过，但 C 把之前 root 发信人当 parent，ASK/DONE 发给 root；A 等不到，超时失败。正常退出后 remaining=[] |
| Skill 修订后的同路径恢复交流 | `actual-agent-restore-2026-09-13T16-15-50.927Z/` | PASS；同 ID/session/config，list 无 spawn，A 唤醒无模型回合，A/C 直连；退出 49 ms |
| 最终源码恢复复测（含收紧总耗时断言） | `actual-agent-restore-2026-09-13T16-27-08.317Z/` | PASS；原树退出 50 ms，恢复树退出 51 ms；六个历史 PID 均消失 |
| close 整棵 A/C；先 A 后 C resume，不触发模型；再通信 | `actual-agent-close-2026-09-13T16-18-48.320Z/` | PASS；最终全树退出 46 ms |
| C 生成中 interrupt；同进程继续新消息 | `actual-agent-interrupt-2026-09-13T16-19-59.261Z/` | PASS；进程身份未变，最终退出 36 ms |
| root SIGKILL | `actual-agent-kill-2026-09-13T16-20-29.671Z/` | PASS；全树自动退出 67 ms |
| 中间 A SIGKILL，C 自动退出、root 仍活着 | `actual-agent-intermediate-2026-09-13T16-20-53.375Z/` | PASS；含随后 root 正常关闭共 86 ms |
| 暂停 root，确认 C 的真实 bridge tool 无结果，再杀 root | `actual-agent-busy-2026-09-13T16-21-13.830Z/` | PASS；自动退出 69 ms |
| 最终 busy 总耗时断言复测 | `actual-agent-busy-2026-09-13T16-28-20.150Z/` | PASS；自动退出 69 ms |
| 原生 clone/fork 历史可读、mutation 被拒绝、旧后代退出 | `actual-agent-fork-2026-09-13T16-21-37.667Z/` | PASS；最终 root 退出 16 ms |
| 旧 v1 原生会话副本继续新消息与 A/C 直连 | `actual-agent-legacy-2026-09-13T16-23-06.037Z/` | PASS；不 replay Task/旧工具，原始三个文件哈希未变；退出 40 ms |
| 不带 message 创建 A | `actual-agent-idle-2026-09-13T16-24-02.446Z/` | PASS；open/idle、零 assistant；随后发消息创建 C 并完成 A/C；退出 51 ms |

恢复首轮失败是**模型选错 agentId**，不是桥接篡改发送者/接收者。修订 Skill 明确 sender 不等于 parent、祖先来信不改变 parent、必要时查询 list 的 parent header；harness 要求 C 先读 Skill 再使用运行时 parent ID，未直接提供 A ID。因此后续 PASS 证明的是该指引下的执行，不声称模型永远正确理解身份。失败原始记录没有覆盖。

旧格式验证从旧真实 `actual-tree-ac-restore-2026-09-13T14-13-59.150Z/` 复制 root/A/C；仅在副本用原生 `SessionManager.appendCustomEntry` 追加 v1 路径重定位，保留旧模型上下文和 26 条 Task 历史记录。当前插件读取无名旧 Agent 的稳定 fallback name；list 不 spawn，send C 才懒唤醒 A/C，A 无新模型回合；随后直连，新增 registry 只有 v2，新增模型调用没有旧接口。三个源文件 SHA-256 前后相同，详见结果的 `legacy.hashes`。

## 严格退出与清理

观察者只正常关闭 root，或注入计划内的 root/中间 SIGKILL（busy 另有 root SIGSTOP）。没有手动补杀后代、guardian/reaper 或延长失败 oracle。记录的退出均低于 3 秒；最终 harness 另加入总耗时断言，避免把 close 等待与随后 disappearance 等待各算一段而放宽总门槛；在最终 restore/busy 复测通过。

最终汇总 `.local/implementation/agent-final-audit.json`：13 次实际运行，12 PASS、1 次原始失败保留，live=0。全部本轮实际受控 PID/identity 已再次确认不存在；所有测试 tmux 窗口在结果消费后单独移除。保留 native session、日志及崩溃 fixture 的 owner 标记作为证据，不批量清除用户数据。

## 自审结果与交付边界

直接自审（遵守不委派 reviewer 的要求）：

- `src/`、Skill、当前脚本中无 Task 实体/旧公共工具；旧字段只在协议拒绝与兼容验证中出现。没有改名 Job/Run 业务对象。
- 身份只注入 own/parent ID；名字用于 session/查询。Skill 承载工作流，不把 sender 当 parent。
- 普通 assistant 留在原生历史，不要求结果提交、不自动广播或推测问答归属。accepted/delivered/idle 都不代表业务成功。
- 原生注册表仍是唯一关系事实源；读取使用物理历史，游标可见同 Message ID 后续追加的状态。子不能读取祖先私聊。
- 保留未知状态拒绝重复启动、fork 只读、首次 assistant 持久化门、owner 独占和持久化失败时的退出尝试。
- 当前 README/需求/设计/路线/实施索引已同步，旧报告已标历史；当前 Markdown 本地链接及两个实际验证脚本语法检查通过。该轮验证没有 commit/push/npm 发布、进一步全局配置改动或其它项目修改。

未覆盖/不承诺：四进程兄弟组合、Linux；所有模型都遵守消息语义；真实模型下 steer 的完整时序组合（沿用 Pi 原生交付语义、合同/路由测试覆盖）；所有自动压缩/重试组合。读取仍整文件解析，非超大历史流式索引；可见文本不保证通用脱敏；跨文件/延迟追加不提供全局因果排序。原生 append 不保证 fsync/exactly-once。资源有每树 128 Agent/2048 Message 上限，不自动淘汰历史。
