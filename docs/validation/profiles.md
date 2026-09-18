# Agent profile 验证

状态：**PASS**。macOS、Pi 0.85.1、真实模型 **`openai-codex/gpt-5.6-luna` / high**；本次只用到 root 与 1 个 child，未超出三主体上限。证据保存在 Git 忽略的 `.local/implementation/`。

## 确定性与原生无模型

`npm run typecheck`、`node scripts/check.mjs`、`npm test`：**115/115 PASS**。新增/更新覆盖：markdown frontmatter（含 `thinking`、非法值忽略）、Pi 目录发现（项目 `.pi/agents`、祖先 `.agents/agents`、用户 `getAgentDir()` 与 `~/.agents`）、catalog 只返回元信息、创建期快照与恢复、bridge 必填 name + 可选 profile、child 系统提示与启动参数。

## 真实模型证据

脚本 `scripts/actual-profile-check.mjs`（`PI_SUBAGENT_RUN_ACTUAL=1`），证据目录：

- `.local/implementation/actual-profile-2026-09-16T12-39-56.417Z/result.json`（含 `status: PASS`、`answer`、`injected`、`processes`、`exitElapsedMs`）
- 同目录 `events.json`、`root.jsonl`、`pi-subagent/<child>.jsonl`、`pi-subagent/<child>.jsonl.system.md`

流程：临时项目写入 `.pi/agents/reviewer.md`（`name/model/thinking` + prompt），root 以该项目为 cwd 启动；root 调 `agent_profiles`，再按 `profile: reviewer` 创建 `Profile Reviewer`。

| 检查 | 结果 |
| --- | --- |
| `agent_profiles` 返回该 profile 元信息 | PASS：`{name, description, model, thinking}`；不含 prompt、source、scope |
| 创建记录快照 | PASS：`profile.name=reviewer`、`profile.prompt` 与文件一致，`model=openai-codex/gpt-5.6-luna`、`thinkingLevel=high`、`name=Profile Reviewer` |
| child 系统提示注入 | PASS：`<child>.system.md` 同时包含 profile prompt、`Your Agent ID: <child>`、`Parent Agent ID: <root>`、`Agent Profile: reviewer` |
| 模型实际使用 profile 提示 | PASS：task 只要求“确认 profile”，child 助手输出 `PURPLE`（该词只存在于 profile prompt） |
| 原生 assistant 元数据 | PASS：provider/model 均为 Luna/high |
| 原生 session 名 | PASS：`session_info.name = Profile Reviewer` |
| 全树退出 | PASS：root 与 child 进程身份均消失，`exitElapsedMs = 18`（< 3000） |

## 本轮发现并修复的问题

**`before_agent_start` 不会在消息驱动的回合触发。** child 的输入经 bridge `inbound_message` 帧 → `pi.sendMessage({triggerTurn:true})` 投递（更早版本经 `pi_subagent_receive` 命令）；Pi 的 `sendCustomMessage(triggerTurn)` 直接调用 `_runAgentPrompt`，不经过会 emit `before_agent_start` 的 `prompt()` 路径。因此“在 child 的 `before_agent_start` 里追加 own/parent ID 与 profile 提示”实际上从未生效；此前的 A/C 真实验证依赖 Skill 指引查询 `agent_list` 获取 parent ID，所以没有暴露这一点。

修复：child 的身份与 profile 提示改为在启动时写入 `<childSessionFile>.system.md`，并通过 `--append-system-prompt <file>` 注入基础系统提示（`rpc/agent-runtime.ts` 的 `childSystemPromptAdditions` / `childRpcArgs`）。root 会话仍每回合走 `before_agent_start`。验证脚本直接读取该文件确认注入，并用行为标记确认模型确实读到了它。

## 回归：A/C 真实套件

同一源码改动（child 改为启动时注入系统提示）后重跑 `scripts/actual-tree-check.mjs ac`：**PASS**，root/A/C 三主体，A/C 直连 ASK/ANSWER/DONE 与可见答案均正常，全树退出 29 ms。证据：`.local/implementation/actual-agent-ac-2026-09-16T12-43-15.351Z/result.json`。

## 尚未覆盖

- 修复后未重跑 restore、close、interrupt、kill、busy、fork、legacy、idle 真实模式；child 系统提示内容变化可能影响其表现，需要复测。
- profile 的 model/thinking 覆盖优先级未用“与调用者不同的值”实测，因为项目约束真实主体只用 Luna/high；该优先级由确定性测试覆盖。
- profile 目录祖先遍历、用户目录 `PI_CODING_AGENT_DIR` 覆盖仅确定性测试覆盖，未做真实模型验证。
- Linux 与四进程兄弟组合仍未实测。
