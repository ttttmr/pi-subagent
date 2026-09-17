---
name: agent-coordination
description: "Coordinate persistent Pi child Agents using agent_create, agent_send, agent_read, and lifecycle tools. Use when delegating work, communicating with a parent or child Agent, reporting a result or blocker, inspecting progress, or resuming a child."
---

# Agent coordination

There are only Agents and Messages. An Agent is a persistent Pi session, not a unit of work. Use the runtime-provided own and parent Agent IDs; never guess them from names or message history. A message's sender is not necessarily your parent: any authorized ancestor can message you directly. Receiving such a message never changes your parent. If uncertain, call `agent_list` once and use its parent header. Names describe purpose and need not be unique.

## Tools

- `agent_create({name,cwd,profile?,model?,thinking?,message?})`: create a child. `name` is always required; a profile never supplies it, so one profile can create several named Agents. `profile` is optional and supplies model, thinking, and system prompt from a Pi `.pi/agents` or `.agents/agents` markdown file. Explicit `model`/`thinking` override the profile; `message` is the initial task message, not an override of the profile prompt. Omit `message` to leave it idle. Model (`provider/id`) and thinking inherit at creation and remain fixed.
- `agent_profiles({})`: read-only metadata list of optional profiles (name, description, model, thinking). Call it before `agent_create` when a reusable role might fit; pass a listed name as `profile`. It only lists; it does not create an Agent.
- `agent_send({agentId,text,delivery?})`: send text to an ancestor or descendant. Default `followUp` queues after the recipient's current turn. `steer` intervenes at a safe model/tool boundary, not by aborting an executing tool. Message status is two-phase: `accepted` = sent and queued, not yet read; `delivered` = the recipient's session has flushed the message (read-confirmed). A send returns within ~5s: if the recipient is idle the confirmation usually lands inside the window and the send finishes as `delivered`; otherwise it returns sent-unread and stays `accepted` until the read lands, when you receive a read-receipt system message in your own session (message id + sender → reader, never the body). A `failed` receipt is a hard transport/rejection failure; `unknown` appears only after a restart or interrupted queue and means inspect, do not resend blindly.
- `agent_read({agentId,types?,cursor?,limit?})`: immediately read self or descendant history. Types: `user`, `assistant`, `agent_message`, `tool_call`, `tool_result`, `event`. Keep the returned cursor and same filter for incremental reads, including later delivery updates. Ancestor private dialog is not readable.
- `agent_list({recursive?,states?,excludeStates?,cursor?,limit?})`: self and immediate parent are fixed headers; children/descendants are paged. Optional `states` selects lifecycle states (`starting/open/closing/stopped/closed/unknown`) and `excludeStates` drops them; both filter the candidate set before paging, so pages stay full, and nothing is filtered by default. The self/parent headers are always returned. It is caller-relative, not a global registry.
- `agent_status({agentId})`: execution observation. Parent status exposes only compact metadata.
- `agent_interrupt({agentId})`: descendant Esc semantics—clear queued input and abort the current turn. Keep the Agent and its descendants; existing side effects are not undone.
- `agent_close({agentId})`: close a descendant and its entire subtree. Keep history.
- `agent_resume({agentId})`: explicitly reopen a closed descendant with the same ID, session, and configuration, without starting a model turn. Reopen closed ancestors first.

## Simple workflow

Create a child with a concrete goal, relevant inputs, constraints, and expected evidence in the message. Parent dialog is not automatically copied. Read ordinary assistant output or explicit Agent messages to inspect results.

If you have a parent, when you have a result or blocker, **proactively use `agent_send` to your parent Agent ID** with the result/evidence or the decision needed. If your parent is `null`, deliver the result to the user instead. Do not assume your ordinary final answer was sent to the parent. Do not repeatedly echo incoming acknowledgements or auto-forward every reply. Continue handling later messages in the same session.

`open` + `idle` means not currently generating, not work success. Activity can be `generating`, `tool`, `compacting`, or `retrying`. Parent loss stops descendants. Sending to a confirmed `stopped` Agent lazily wakes it and needed stopped ancestors. Sending never reopens `closed` Agents. Consume results only from your own inbox (a delivered `agent_message` or a read receipt); a recipient's transcript is not your delivery channel. For `unknown` state or a timed-out receipt, inspect first; do not create a replacement or retry a side effect blindly.

Close children when their retained sessions are no longer needed. Interrupt is not close, and neither operation rolls back work already done. These tools coordinate local processes; they do not provide a filesystem or network sandbox.

Session files are runtime-owned: each Agent's native session lives under the root session directory in `pi-subagent/`, and the tree registry lives in the root session. Refer to Agents by ID through these tools; do not create, edit, move, or delete session files.
