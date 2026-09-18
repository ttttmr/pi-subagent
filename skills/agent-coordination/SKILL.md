---
name: agent-coordination
description: "Coordinate persistent Pi child Agents using agent_create, agent_send, agent_read, and lifecycle tools. Use when delegating work, communicating with a parent or child Agent, reporting a result or blocker, inspecting progress, or resuming a child."
---

# Agent coordination

There are only Agents and Messages. An Agent is a persistent Pi session, not a unit of work. Use the runtime-provided own and parent Agent IDs; never guess them from names or message history. A message's sender is not necessarily your parent: any authorized ancestor can message you directly. Receiving such a message never changes your parent. If uncertain, call `agent_list` once and use its parent header. Names describe purpose and need not be unique.

## Tools

- `agent_create({name,cwd,profile?,model?,thinking?,message?})`: create a child. `name` is always required; a profile never supplies it, so one profile can create several named Agents. `profile` is optional and supplies model, thinking, and system prompt from a Pi `.pi/agents` or `.agents/agents` markdown file. Explicit `model`/`thinking` override the profile; `message` is the initial task message, not an override of the profile prompt. Omit `message` to leave it idle. Model (`provider/id`) and thinking inherit at creation and remain fixed.
- `agent_profiles({})`: read-only metadata list of optional profiles (name, description, model, thinking). Call it before `agent_create` when a reusable role might fit; pass a listed name as `profile`. It only lists; it does not create an Agent.
- `agent_send({agentId,text,delivery?})`: send text to an ancestor or descendant. Default `followUp` queues after the recipient's current turn. `steer` intervenes at a safe model/tool boundary, not by aborting an executing tool. The send waits up to ~5s for the recipient's session to flush the message: a read that lands inside the window returns `delivered` (read-confirmed) inline, otherwise you get `accepted` (sent and queued, not yet read). A hard failure (rejected target, bridge down, enqueue error) is returned inline as `failed`, not as a receipt. Only `accepted` can still resolve later, so a later outcome arrives as a **delivery-receipt system message in your own session that wakes you**: `delivered` when a queued message is read later, `dropped` when the recipient ended (interrupt/close/exit) before reading it. Receipts carry message id + sender → recipient + outcome, never the body. `unknown` is not a receipt; it means restart recovery or an undeterminable delivery — inspect with `agent_read` and never resend blindly.
- `agent_read({agentId,types?,limit?,page?})`: immediately read self or descendant history. Types: `user`, `assistant`, `agent_message`, `tool_call`, `tool_result`, `event`. Pages anchor at the newest end: page 1 (default) is a chronological window ending at the live end — the right call when you were just woken by an error or need the latest state; page 2 is the window before it, and so on. Every read is a fresh snapshot: newly appended entries (including delivery-status updates) shift into page 1, so re-read page 1 to observe new activity. Ancestor private dialog is not readable.
- `agent_list({recursive?,states?,excludeStates?,cursor?,limit?})`: self and immediate parent are fixed headers; children/descendants are paged. Optional `states` selects lifecycle states (`starting/open/closing/stopped/closed/unknown`) and `excludeStates` drops them; both filter the candidate set before paging, so pages stay full, and nothing is filtered by default. The self/parent headers are always returned. It is caller-relative, not a global registry.
- `agent_status({agentId})`: execution observation. Parent status exposes only compact metadata.
- `agent_interrupt({agentId})`: descendant Esc semantics—clear queued input and abort the current turn. Keep the Agent and its descendants; existing side effects are not undone.
- `agent_close({agentId})`: close a descendant and its entire subtree. Keep history.
- `agent_resume({agentId})`: explicitly reopen a closed descendant with the same ID, session, and configuration, without starting a model turn. Reopen closed ancestors first.

## Simple workflow

Create a child with a concrete goal, relevant inputs, constraints, and expected evidence in the message. Parent dialog is not automatically copied. Read ordinary assistant output or explicit Agent messages to inspect results.

If you have a parent, when you have a result or blocker, **proactively use `agent_send` to your parent Agent ID** with the result/evidence or the decision needed. If your parent is `null`, deliver the result to the user instead. Do not assume your ordinary final answer was sent to the parent. Do not repeatedly echo incoming acknowledgements or auto-forward every reply. Continue handling later messages in the same session.

Treat your own children the same way: dispatch is asynchronous. After `agent_create` or `agent_send`, do not sleep, poll, or wait for the result — it arrives as an `agent_message` or delivery receipt and wakes you. Continue other work, or end your turn; ending the turn is the right move when you have nothing else to do.

`open` + `idle` means not currently generating, not work success. Activity can be `generating`, `tool`, `compacting`, or `retrying`. Parent loss stops descendants. Sending to a confirmed `stopped` Agent lazily wakes it and needed stopped ancestors, so that send can take longer than the 5s window. Sending never reopens `closed` Agents. Consume results only from your own inbox (a delivered `agent_message` or a delivery receipt); a recipient's transcript is not your delivery channel, and a receipt means the message reached or left the recipient's session, never that it acted on it. A delivery receipt wakes you, but it is bookkeeping: do not reply to it, re-acknowledge it, or forward it; act only if you have real work. For `unknown` state or an undeterminable delivery, inspect first; do not create a replacement or retry a side effect blindly.

When a descendant's settled turn ends with a model/provider error (for example `fetch failed` after auto-retries are exhausted), the harness pushes a **turn-error system message into your own session** — it wakes you, so you never wait for a child that silently died mid-report. It carries the child ID/name, the error reason, and the timestamp; the child's own state records the same reason as its `lastTurnError`. A reasonable reaction is one `agent_send` asking it to continue (its session, context, and children are intact), or a page-1 `agent_read` with `types: ["assistant", "tool_call", "event"]` if the error repeats.

Close children when their retained sessions are no longer needed. Interrupt is not close, and neither operation rolls back work already done. These tools coordinate local processes; they do not provide a filesystem or network sandbox.

Session files are runtime-owned: each Agent's native session lives under the root session directory in `pi-subagent/`, and the tree registry lives in the root session. Refer to Agents by ID through these tools; do not create, edit, move, or delete session files.
