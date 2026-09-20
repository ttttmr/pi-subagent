# pi-subagent

English | [简体中文](README.zh-CN.md)

Persistent child agents for Pi, with two-way messaging, independent context, and nested coordination. The core concepts are **Agent and Message**. There is no task state machine, result-submission API, workflow/approval framework, or permission policy. Optional **agent profiles** only supply a model, thinking level, and system prompt; they are configuration, not a role or permission boundary.

The Agent-only implementation and read-only TUI are complete. Type checking and 200 deterministic/native no-model tests pass. Real-model validation covers direct messaging, recovery, legacy compatibility, lifecycle controls, and agent profiles; see the [validation records](docs/validation/agent-only.md). Linux and the four-process sibling configuration have not been tested.

## Usage

Requires Node.js ≥ 22.19, Pi, and working model authentication. The validation baseline is Pi 0.85.1 on macOS. This package has not been published to npm. Run these commands from the repository root:

```bash
npm ci
npm run typecheck
npm test
```

Install the current source with `pi install .`, then start or reload a Pi session. Alternatively, load the extension and bundled skill explicitly:

```bash
pi --extension . \
  --skill ./skills/agent-coordination/SKILL.md
```

Do not load `src/child-extension.ts` on its own; it is only for managed child processes. In a new root session, **complete one normal conversation turn before creating an agent**. Pi may buffer session entries until the first assistant response. During that window, the extension returns `PERSISTENCE_UNAVAILABLE` without starting a child. Do not bypass this gate with a fabricated assistant response, hand-written session entries, or `--no-session`.

Example request:

> Use agent_create to create a child named "README review", with cwd pointing to the target directory. In message, ask it to review the README without editing and report its findings to the parent with agent_send. Keep the returned agentId.

## Ten tools

| Tool | Behavior |
| --- | --- |
| `agent_create({name,cwd?,profile?,model?,thinking?,message?,doneWithinMs?})` | `name` is always required and need not be unique; an omitted `cwd` inherits the caller's working directory; the native session name becomes `subagent: <name>`, while the registry keeps the bare name. Omit message to create an idle agent without a model call. An optional compatible profile supplies model, thinking, and system prompt. Explicit model/thinking override the profile; message is the initial task, not an override of the profile prompt. Model and thinking settings inherit a snapshot of the caller's defaults at creation; `agent_config` can later change them only for strict descendants. `doneWithinMs` bounds the initial message's completion (see `agent_send`). |
| `agent_profiles({name?})` | Read-only metadata list of optional profiles discovered from Pi's `.pi/agents` and `.agents/agents` directories: name, description, model, thinking. Pass a listed name as `agent_create` `profile`, or as `name` to read that profile's current on-disk definition including its prompt and path. |
| `agent_send({agentId,text,delivery?,doneWithinMs?})` | Work, questions, replies, and reports are ordinary messages. `steer` reaches a busy recipient at its next safe boundary; the default `followUp` waits for the recipient's whole turn to end, so a long-running turn delays it indefinitely. Waits up to ~5s for a read acknowledgement and reports `readState`: `read`, `queued` (recipient busy, message waits behind its turn), or `unconfirmed` (idle recipient did not flush it). `doneWithinMs` bounds the wait for a reply (1min–24h, default 30min): any message back from the recipient after it read yours discharges the bound silently — a settled turn alone does not count, since the recipient may be idle waiting on its own subagent. If no reply arrives in time, one watchdog alert wakes the sender with evidence (still unread vs. read-but-no-reply). It never interrupts or kills the recipient. |
| `agent_read({agentId,types?,limit?,page?,order?})` | Immediately reads a page of visible native history for self or a descendant. Types: user/assistant/agent_message/tool_call/tool_result/event. Ordering and paging are independent: `order` sorts the merged timeline (newest first by default, so page 1 opens on the latest activity; oldest reads chronologically) and `page` walks it. A fresh read picks up newly appended entries and delivery updates. Injected delivery receipts, turn errors, runtime faults, and watchdog alerts appear as `event` items. No wait parameter. |
| `agent_list({recursive?,states?,excludeStates?,limit?,page?,order?})` | Always includes self and the immediate parent, followed by a page of direct children or all descendants, ordered by creation time (newest first by default, `order: oldest` flips it). Optional `states` keeps only those lifecycle states and `excludeStates` drops those states; both filter the candidate set before paging, so pages stay full, and neither filters by default. Self/parent headers are always returned, and `total` reports the filtered-set size. Retains exited agents. |
| `agent_status({agentId,detail?})` | Observes execution, not task success or business outcomes. Also reports `pendingInbound`, the queued messages the target has not read yet. The bounded default omits the frozen profile prompt; `detail: true` returns the full record. |
| `agent_interrupt({agentId})` | Pauses a descendant's current turn, retaining its process, session, descendants and queued input. Queued messages stay readable, so an interrupted agent still reads what was already sent, and it then runs that queued turn. Because it waits for the child to become idle, it returns after the queue drains; a very long queued turn can outlast the RPC timeout, which is reported as `PI_SUBAGENT_ABORT_PENDING` (pause requested, completion unconfirmed; check `agent_status`) rather than as a failure. Does not undo side effects. |
| `agent_close({agentId})` | Closes a descendant subtree, confirming each process has exited and retaining history. The caller's own completion waits for already-read messages to that subtree are cancelled; unread messages are dropped by lifecycle teardown. |
| `agent_resume({agentId})` | Explicitly reopens a closed descendant with the same ID/session/config, without a model turn. Reopen closed ancestors first. |
| `agent_config({agentId,model?,thinking?})` | Changes the model and/or thinking level of a strict descendant. Open agents update immediately; stopped agents use the new values on their next wake. At least one field is required; this never starts a model turn. Pi may clamp thinking to the target model's supported level, and the observed value is retained. |

Lifecycle (`starting/open/closing/stopped/closed/unknown`) and activity (`idle/generating/tool/compacting/retrying/unknown`) are separate. **Idle does not mean the work succeeded.** Read ordinary assistant responses with agent_read. The coordination skill instructs children to report results or blockers to their parent with messages. When a descendant's settled turn ends with a model/provider error, the parent session receives a turn-error system message (wake-up trigger) with the child ID, error reason, and timestamp; `agent_status` also exposes the same reason as the child's `lastTurnError`. Deterministic runtime/protocol failures likewise produce a runtime-fault system message and persist as `lastRuntimeFault`. Behavior-policy alerts are separate: every message carries a completion bound (`doneWithinMs`, default 30min, set per send to match the task), discharged when the recipient replies or when the caller explicitly closes the target subtree — the latter persists `completionCancelledAt` for the caller's already-read messages. An overdue bound pushes one watchdog system message to the sender, persisted on the message as `deadlineAlertedAt`, without changing any lifecycle state. For a profiled agent, `agent_list` and the default `agent_status` view show only the profile name; `agent_status` with `detail` returns the frozen creation-time snapshot, which can differ from the current profile file that `agent_profiles` reads.

Identity prompts use two English lines: `Your Agent ID: <id>` and `Parent Agent ID: <id or null>`. When a profile is set, a third line `Agent Profile: <name>` is appended. They contain only these identifiers; message bodies stay unchanged. The root session appends its identity per turn in `before_agent_start`. Children append fixed identity and a short reminder to read the bundled `agent-coordination` Skill first, then the optional profile label and prompt, at spawn through `--append-system-prompt <file>`, because message-triggered turns do not fire `before_agent_start`. Incoming message content is `[From Agent <sender-id>]` followed by the body. The authenticated runtime determines the sender, not the model. Message IDs and delivery states remain available in structured receipts and queries.

## Agent profiles

Profiles are optional and read-only. They use Pi's own resource layout with the standard markdown agent format: YAML frontmatter plus a body. Only **name (the selector), model, thinking, and prompt** are adapted; every other field is ignored.

| Scope | Pi layout |
| --- | --- |
| Project | `<cwd>/.pi/agents/**/*.md`, and `.agents/agents/**/*.md` from `<cwd>` up through the git root |
| User | Pi's agent dir `agents/**/*.md` (default `~/.pi/agent/agents/**/*.md`, follows `PI_CODING_AGENT_DIR`), and `~/.agents/agents/**/*.md` |

Frontmatter uses `name` (required), `description`, `model`, and `thinking`; the body is the prompt. Priority is project over user, `.pi` over `.agents`, and nearer ancestors over farther ones. A model value is used only when it is `provider/id`; aliases such as `sonnet` are ignored and the caller's snapshot applies instead. A `thinking` value is used only when it is one of Pi's levels. The prompt is appended to the child system prompt after the fixed identity and coordination reminder, and is bounded to 32 KiB. Children receive fixed runtime guidance first, then the optional profile label and prompt, at spawn through `--append-system-prompt <file>`, so message-triggered turns get them even though they do not fire `before_agent_start`. The profile name is only a selector: `agent_create` always needs its own `name`, so one profile can create several agents. The resolved model, thinking, and prompt are frozen on the Agent record, so resume never re-reads a changed or deleted profile file. Profiles are configuration, not a sandbox. Without `profile`, the child still receives its identity and coordination-Skill reminder.

## TUI viewer

Fixed UI labels use short English text; agent names and message bodies stay unchanged. The overview above the editor is hidden when the current agent has neither a parent nor children, or has not been registered. Otherwise it shows only the immediate parent, `Self`, and direct children, with no grandchildren or entry-point hints. Other agents use names, with short IDs only to disambiguate duplicates. Each entry shows one current state and refreshes in the background. Active children (starting, generating, tool, compacting, retrying, or closing) come first, followed by inactive children. Within each group, newer children come first by creation time. The overview is framed as an `Agents` card, separate from the transcript. It shows up to five children, then `+ N more` for the remaining count, using at most ten lines including the parent, Self, and borders. Closed children are hidden, so finished relations do not crowd out live rows; stopped children stay visible because a new message can still wake them. A `↓N` marker counts accepted inbound messages that have not reached that agent's context yet (the same `pendingInbound` as `agent_status`, covering both the message-box window and the native queue): dim while the recipient is busy and the wait is a normal queue, warning while idle and the read is overdue. The same marker appears on `/agents` tree rows, and the detail header spells it out as `Inbound: N queued` or `Inbound: N unconfirmed`. It does not capture editor keys or terminal scrolling; use `/agents` to browse the full list.

Incoming and outgoing messages share a direction, receipt, and body layout without duplicate call/result output. Incoming messages use Pi's native message-card background and the same padding as tool cards. Other tools use dedicated templates such as `Create Review · idle` and `Status Review · tool`. Use Pi's expand key, `Ctrl+O` by default, to view long messages and tool results.

Enter `/agents` to open a read-only agent tree. Each row shows one current state; `↑↓` selects, `←→` collapses or moves between parent and child, `f` opens the state filter, and `Esc` closes. Press `Enter` to stack a detail panel above the tree:

- The top shows basic info: name and state, ID, model, thinking level, profile, parent/children, cwd, and any stop reason or last turn error.
- The bottom shows the agent's conversation in time order: user and assistant turns, tool calls and results, events, and coordination messages. It opens anchored at the newest entry. User and assistant turns render through Pi's own message components, so Markdown, code highlighting, the user-message card, and thinking visibility match the main transcript; each tool call and its result share one Pi-style card, and blocks keep Pi's leading-blank-line spacing.
- `↑↓` scrolls a line, `PageUp/PageDown` pages, `Home/End` jumps to the earliest/latest, `e` expands technical fields and tool payloads, and `r` re-reads. Scrolling to the top backfills the previous page. `Esc` returns to the tree; press it again to close. In Pi's regular TUI mode the terminal or tmux may consume `PageUp`/`PageDown` for its own scrollback, so `↑↓` is the reliable line key.
- The list is strictly read-only: no editing, sending, or lifecycle controls. Delivery-state updates collapse into one message row, and per-activity heartbeats never enter the dialog; lifecycle milestones stay.
- While an agent is working the panel refreshes automatically. When pinned to the bottom, new entries follow; after you scroll up, your position stays and the status line shows `↓ N new`.

`f` opens a filter panel under the tree with one tri-state row per lifecycle state: `any`, `only`, or `hide`. Space or Enter cycles the selected row, `x` clears every row, and `Esc` returns to the tree. The semantics match `agent_list`'s `states` and `excludeStates`, so `only` selects states and `hide` drops them; a single row cannot express both at once. Live sessions start at `hide closed`, and forks start unfiltered because a fork can be entirely closed. The title always reports the filter (`filter · hide closed`, `filter · all`).

Filtering prunes the tree and nothing else. A non-matching node stays as dim context while it still holds a visible descendant, so `only` filters never orphan a match, and collapsing hides descendants rather than a whole matching subtree. Changing the filter moves the selection to itself, its nearest matching ancestor, or the first visible match, so the tree shows exactly the filter result; a node that changes state under the selection stays visible until the selection moves. When nothing matches, the tree reports `No agents match the filter · f to change`. Filters live with the open viewer: no persistence and no effect on tool calls.

Navigation follows Pi's keybindings, and the panels show the actual bindings. Selecting a child only changes what you view. It does not switch sessions, wake the agent, or change model context. Tool output retains its call-time snapshot; use the overview and viewer for live state. Idle is not success, and a read receipt is not completed work. Forks are marked as read-only history.

History is paginated on demand; only a working agent is polled, and polling is gated by file mtime/size and registry growth. Native reads still read whole files and retain their content truncation limits. See the [TUI validation record](docs/validation/tui.md) for implementation and terminal checks.

## Recovery and boundaries

Reopen the original root session with Pi's native session picker. Recovery and agent_list do not start children. Sending a new message to a stopped target lazily wakes the necessary ancestors and target, retaining their IDs, sessions, and configuration. Ancestors do not take extra model turns. Sending cannot reopen a closed agent, and an unknown state prevents duplicate spawning. A fork is a read-only historical view, not a new owner of the original tree.

- Message status: `accepted` = sent and queued, not yet read (the only non-terminal state); `delivered` = the recipient's session flushed the message (read-confirmed); `dropped` = the recipient ended (close/exit) before reading it; `failed` = a hard transport/rejection failure; `unknown` = restart recovery or an undeterminable delivery. A send waits up to ~5s and returns `delivered` inline when the read lands inside the window, otherwise `accepted`; a hard `failed` is returned inline too. A later `delivered` or `dropped` outcome arrives as a delivery-receipt system message that wakes the sender (message id + sender → recipient + outcome, no body). Only `unknown` is not automatically replayed and must be inspected.

- Inbound messages coalesce at the receiver: anything aimed at one session is buffered briefly and injected as one ordered batch, so a burst of agent messages and delivery receipts lands inside a single turn instead of waking the recipient once per notification. A `steer` delivery flushes the pending batch immediately.
- Each child is a Pi-native session: Pi allocates its id and `<timestamp>_<sessionId>.jsonl` file name inside the root session's directory, and the child's `agentId` is that same session id. The header's `parentSession` points at the direct parent's session file, so `/resume` nests subagent sessions under their parent, and the native session name is `subagent: <name>`. Child sessions are therefore visible to the picker and to `pi -c`; opening one directly is read-only, because the root extension detects `parentSession` and does not take over the session. If a child session file is deleted and later rebuilt by a bare append (no header), startup rejects it with `PI_SUBAGENT_CHILD_SESSION_INVALID`. Sessions written before this layout keep the Pi session id and path they were created with; the recorded session path stays authoritative, so an id mismatch does not block a resume, and old children remain startable. The spawn-time system-prompt file is `<child>.system.md`. The registry stays in the root's native custom entries; the root's owner marker sits beside the root session file.
- The sole registry is the root's native Pi custom entries. Each child has its own native Pi session; there is no second database or relationship log. Legacy v1 Agent/Message records are projected read-only. Task history is not executed or converted into new messages, and old files are not rewritten for migration.
- Every descendant must exit when a parent process exits. Cleanup uses core close, native RPC disconnect, and each child's watchdog, with no reaper, guardian, or daemon. A failed strict lifecycle test is reported as a failure, not made to pass by manually killing processes.
- Children run as full Pi sessions: they load the same extensions, skills, prompt templates, themes, and project context as a normal session under the same project-trust rules, with the managed child extension and bundled skill added on top. They do not copy the parent's conversation. This is not a filesystem or permission sandbox: children retain the host user's permissions.
- Reads exclude hidden reasoning, raw RPC/authentication data, and token streams. Visible tool output can still contain sensitive text printed by the user; this is not a general-purpose redactor. Pages contain at most 100 items with content truncation. Native history is still read as a whole file.
- Each tree retains at most 128 agents and 2,048 messages, including history. At the limit, new entries are rejected; history is not automatically deleted.
- A child tool's AbortSignal cancels only its local bridge wait, not an operation already accepted by the root. Check receipts/history before retrying.
- After a lifecycle persistence failure, the manager refuses further coordination but still attempts to clean up all owned processes. It cannot claim that state records were updated.
- A root's owner marker is created exclusively and released on normal shutdown. A crash may leave `<root-session-file>.pi-subagent-owner`. On `ROOT_OWNER_CONFLICT`, confirm the original owner and all descendants have exited and no other owner exists. The user must then explicitly handle that one marker. Do not bulk-delete markers or native sessions.
- Native append provides no fsync or cross-file transaction. There is no guarantee of power-loss durability, exactly-once delivery, or model compliance with messages.

## Documentation and validation

Local validation evidence, native sessions, and logs live in the Git-ignored `.local/` directory and are not distributed. Documentation uses repository-relative paths or explicit placeholders, not personal home directories, device mount paths, credentials, or local configuration from other projects.

The detailed documents below are currently in Chinese:

- [Requirements](docs/requirements.md) · [Design](docs/design.md) · [Implementation plan](docs/remove-task-plan.md) · [Validation roadmap](docs/roadmap.md)
- [Implementation index](docs/implementation-plan.md) · [TUI design and implementation](docs/tui-plan.md) · [Pi API research](docs/pi-research.md) · [External approaches](docs/research/comparison.md)
- [Agent-only validation and review](docs/validation/agent-only.md) · [Agent profile validation](docs/validation/profiles.md) · [Legacy validation record (historical)](docs/validation/implementation.md)

Real-model tests in this project must use **`openai-codex/gpt-5.6-luna` / `high`**, verified against actual native metadata, with at most three concurrent participants (R/A/C) and no fallback model. This is a project validation constraint, not a hardcoded model default for end users.
