# 直接修复后的自审对照（Task 版历史）

> 保留旧版自审记录，不代表当前 Agent-only 改版已验收。当前范围见 [Agent-only 计划](../remove-task-plan.md)。

这是实现者自审，不是新的独立 review。按用户要求没有再次委派实现者或 reviewer。原独立静态审查 `.local/implementation/review.md` 保留不改写。

| 原发现 | 当前机制 | 复验证据 |
| --- | --- | --- |
| 1 package 误加载 child | manifest 只包含 root；child 显式加载 | `extension-load.test.ts` 覆盖源文件/包目录；真实三层脚本从包目录加载 |
| 2 create 未定义变量 | root 和 child 共用 createAndAssignChild | 语义 `tsc --noEmit`；真实 R 创建 A |
| 3 缺少嵌套路由 | 认证 child_create / child_action 经唯一 root manager | `extension-routing.test.ts`；真实 A 创建 C |
| 4 root 绕过存储 gate | registerRoot 检查 writable；首次 assistant 前拒绝 | `native-storage.test.ts`、`native-root-gate.test.ts` 调用实际注册工具；真实三层测试在正常 assistant 后写入 |
| 5 死亡不更新状态 | runtime exit 回调投影 Task/Agent 并停止后代 | `lifecycle.test.ts`；真实中层 kill 和恢复 |
| 6 busy watchdog 延迟退出 | 父 PID + 进程开始身份；child 自有有界退出与 bridge disconnect | `transport.test.ts`、`child-runtime.test.ts`；真实 busy/root kill，无 observer 子进程清理 |
| 7 close 伪造成功 | exited 才 closed，未知退出保留 unknown；任务终止 | `lifecycle.test.ts`、`restore-integrity.test.ts`；真实正常退出/恢复 |
| 8 cancel 只改状态 | clear_queue + abort；bridge tool 遵循 AbortSignal | `child-cancel.test.ts`；真实 30 秒 read 被取消，原 PID 后续响应 |
| 9 send 等模型结束 | accepted 异步派送；delivery 与 settlement 分离、迟到证据保留 | `lifecycle.test.ts`；真实异步问答 |
| 10 问答与 completion 不通 | 保留 envelope 关联字段，task_complete 与新 settlement 对账 | `protocol.test.ts`、`extension-routing.test.ts`；真实 question 第二任务 |
| 11 共享凭证可冒充 | 每 Agent/连接 generation 一次性授权，仅认证 socket 可发言 | `bridge.test.ts` 伪装/重复/旧连接拒绝，runtime 不再另连同凭证 socket |
| 12 create-close 竞态 | 不跨 I/O 持全局锁；post-await 重查状态与 runtime 身份 | `lifecycle.test.ts` create-close、停止/唤醒及取消并发 |
| 13 fork/reload authority | 全 native entries 恢复；不同 authority fork 只读；同 root 独占 owner | `fork-extension.test.ts`、`native-owner.test.ts`；真实 clone/fork 与原 root 同会话恢复 |

## 后续自审新增修复

- 停止过程中 exit 事件先移除 runtime，不再把后到的成功 close 误判为 unknown。
- 未拥有 runtime 的 restored unknown 不能被 suspend/close 转成已确认退出。
- 取消本地 bridge 等待不撤销 root 已接受的操作；队列清理不是单 Message 撤回。
- native lifecycle 写入失败不会从同步回调抛出并漏掉后代清理；清理尝试所有 owned 子树，汇总错误且拒绝继续协调。`persistence-cleanup.test.ts` 注入持久化失败验证该路径，不声称磁盘故障下记录仍成功。
- owner 标记写入失败释放自己刚取得的文件，不删其它 owner 标记。

## 证据边界

具体命令、原始目录、失败重跑原因和实测时延见[实现验证报告](implementation.md)。真实测试固定 Luna/high，最多同时 R/A/C。兄弟 B 的权限和清理通过确定性测试覆盖，未运行四个同时真实主体；不把这项覆盖差异说成真实四进程通过。macOS 本机结果不代表 Linux 已实测；busy 桥接等待不代表同步阻塞 JS 或任意 detached shell 沙箱保证。未做掉电/fsync 耐久测试。

本表是发现对照，不单独作为 P0–P5 完成声明。最终 package peer metadata 更新后，`direct-final-typecheck.log` 与 `direct-final-tests.log` 记录类型检查和 60 项测试通过；完整计划验收差异见实现验证报告。
