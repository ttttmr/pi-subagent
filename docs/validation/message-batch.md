# 批次消息可靠投递验证

## 根因与修复

旧 `MessageBox.flush()` 逐条注入，仅最后一条 `triggerTurn:true`。Pi 对 busy 会话的 false 消息走延迟追加历史路径，而非原生 followUp 队列：消息可出现在历史中，却不在当前模型循环的上下文副本中；这条追加路径也不触发扩展的消费确认。

现改为同 delivery 的多条消息合并成一个 `pi-subagent-message-batch`，单条消息保持原格式。每次注入均为 `triggerTurn:true`。批次正文保留各消息的身份、回复关联与原文，details 保留独立 payload。steer 与 followUp 不共用 envelope；原生消费事件逐条确认成员 ID，通知/回执不会误触发读取确认。UI 复用各类已有卡片，历史投影拆开通知并跳过注册表已拥有的来信副本。

## 回归证据

- 最终 `npm run typecheck` 通过；`npm test` 276/276 通过。全量日志：`.local/validation/review-current/fixed-{typecheck,tests}.log`。
- 修正 `scripts/actual-burst-check.mjs` 的必填 `expectsReply` 和旧独立消息断言后，`PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:burst` 实测通过：真实 Pi 子进程加载仓库 child extension，以 `openai-codex/gpt-5.6-luna` / high 接收 idle burst；仅一个原生批次，三个成员 ID 均原生确认，仅一条模型回复，完整回显三个随机标记，无工具调用，关闭后 PID 不再存在。日志：`.local/validation/review-current/fixed-actual.log`。此项验证 idle 路径；busy/混合 delivery 仍由下列假模型循环回归覆盖。

- `test/message-box-context.test.ts` 使用真实 Pi Agent 执行循环、`AgentSession.sendCustomMessage` / 延迟追加方法和 Pi 的 `convertToLlm`，由假流式模型捕获实际 provider 输入。会话持久化与启动外壳为内存测试替身，不调用外部模型。
- 红阶段在旧实现上实际运行失败：第二次模型请求包含 `BATCH_LAST`（正对照），但缺少 `BATCH_FIRST`。日志：`.local/validation/interactive-ui/batch-context-red.log`。
- 修复后覆盖 busy、idle 与混合 steer/followUp：整批成员各出现一次、原生消费后逐条确认、无 history-only 追加、同模式一批一个模型回合；混合模式先收到 steer，followUp 不被提升至同一边界。
- 同一上下文测试在仓库 SDK 0.85.1 与用户本机 Pi 0.86.1 均通过。本机版本测试是从正式测试生成的路径替换副本，日志：`.local/validation/interactive-ui/batch-context-global.log`。
- `test/child-cancel.test.ts` 使用真实 bridge 验证：入队/injection 后没有 delivered，调用实际 child 的消费 hook 后两个 ID 均返回 delivered。`test/root-send-receipt.test.ts` 验证 root 批次晚到确认逐条且幂等。
- 单元测试另覆盖窗口、容量、模式边界、关闭、注入失败不重试、关联 metadata、批次卡片独立渲染、历史不重复与脱敏。
- Pi 0.86.1 fullscreen、110×40、`/preview_batch` 合成展示确认一条原生批次呈现两个独立中文发送方卡片，无外部模型调用。捕获：`.local/validation/interactive-ui/batch-cards.txt`。该预览仅检查渲染，不作为投递确认依据。

## 边界

- 不改写用户历史，不自动重发遗留消息，不伪造 delivered。旧消息已在历史中，未来新回合可能读取到，盲目重发会重复。
- 确认表示原生执行循环接收消息，不代表模型完成工作或返回业务结果。
- 不更改每请求 Watchdog 或 replyToMessageId 语义，不新增批次级业务状态。
- 当前运行中的旧扩展实例不会因源文件修改自动升级；部署/重载另行执行，未操作用户提供的会话。
