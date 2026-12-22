# @ttttmr/pi-subagent

English | [简体中文](README-zh-CN.md)

Persistent child agents for Pi, with two-way messaging, independent context, and nested coordination. The core concepts are **Agent and Message**. There is no task state machine, result-submission API, workflow/approval framework, or permission policy. Optional **agent profiles** only supply a model, thinking level, and system prompt; they are configuration, not a role or permission boundary.

The Agent-only implementation and read-only TUI are complete. Type checking and the deterministic/native no-model test suite pass. Real-model validation covers direct messaging, recovery, legacy compatibility, lifecycle controls, and agent profiles; see the [validation records](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/agent-only.md). Linux and the four-process sibling configuration have not been tested.

## Install

Requires Node.js ≥ 22.19, Pi ≥ 1.5.2 (1.x), and working model authentication. The deterministic/native no-model validation baseline is Pi 1.5.2 on macOS; linked real-model records retain the versions used for those runs.

```bash
pi install npm:@ttttmr/pi-subagent
```

Start a new Pi session or run `/reload`. The package includes the extension and the `agent-coordination` skill.

### From source

If you prefer a checkout, run these commands from the repository root:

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

## First use

Do not load `src/child-extension.ts` on its own; it is only for managed child processes. In a new root session, **complete one normal conversation turn before creating an agent**. Pi may buffer session entries until the first assistant response. During that window, the extension returns `PERSISTENCE_UNAVAILABLE` without starting a child. Do not bypass this gate with a fabricated assistant response, hand-written session entries, or `--no-session`.

Example request:

> Use agent_create to create a child named "README review", with cwd pointing to the target directory. In message, ask it to review the README without editing and report its findings to the parent with agent_send. Keep the returned agentId.

## Ten tools (eleven on a root)

Every Agent has the ten tools below. A **root** additionally has `agent_peers`, described under [Peer roots](#peer-roots-same-machine); a child never registers it.

| Tool | Behavior |
| --- | --- |
| `agent_create({name,forkId?,cwd?,profile?,model?,thinking?,message?,expectsReply?,replyWithinMs?})` | `name` is always required and need not be unique; an omitted `cwd` inherits the caller's working directory; the native session name becomes `subagent: <name>`, while the registry keeps the bare name. Omit message to create an idle agent without a model call. An optional compatible profile supplies model, thinking, and system prompt. Explicit model/thinking override the profile; message is the initial task, not an override of the profile prompt. Model and thinking settings inherit a snapshot of the caller's defaults at creation; `agent_config` can later change them only for strict descendants. Set `expectsReply` whenever the initial message hands over work — its Watchdog is the only signal if the child stops silently; `replyWithinMs` defaults to 20 minutes. |
| `agent_profiles({name?})` | Read-only metadata list of optional profiles discovered from Pi's `.pi/agents` and `.agents/agents` directories: name, description, model, thinking. Pass a listed name as `agent_create` `profile`, or as `name` to read that profile's current on-disk definition including its prompt and path. |
| `agent_send({agentId,text,delivery?,expectsReply?,replyToMessageId?,replyWithinMs?})` | Work, questions, replies, and reports are ordinary messages. `steer` is for messages that expire if late (corrections, added constraints) and reaches a busy recipient at its next safe boundary; the default `followUp` is for next-turn messages and waits for the recipient's whole turn to end, so a long-running turn delays it indefinitely. The model-visible result adds a one-sentence factual `summary` of the outcome; the TUI card shows a plainer human status instead. An unread send to a descendant also returns `recipient` (`state`, `activity`, `toolName`, `activityForMs`), so a recipient stuck in one long tool call is visible from the send result. Only the tool name is included; arguments stay behind `agent_status`/`agent_read`, and upward or peer sends carry no snapshot. Set `expectsReply` to create a per-message reply Watchdog; `replyWithinMs` is 1 minute–24 hours and defaults to 20 minutes. Progress reports omit `replyToMessageId`; a final reply includes the request's `messageId` as `replyToMessageId`, clearing only that request. The Watchdog can be used in either communication direction, never interrupts or kills the recipient, and overdue alerts automatically renew the same request. |
| `agent_read({agentId,types?,limit?,page?,order?})` | Immediately reads a page of visible native history for self or a descendant. Types: user/assistant/agent_message/tool_call/tool_result/event. Ordering and paging are independent: `order` sorts the merged timeline (newest first by default, so page 1 opens on the latest activity; oldest reads chronologically) and `page` walks it. A fresh read picks up newly appended entries and delivery updates. Injected delivery receipts, turn errors, runtime faults, and watchdog alerts appear as `event` items. No wait parameter. |
| `agent_list({recursive?,states?,excludeStates?,limit?,page?,order?})` | Always includes self and the immediate parent, followed by a page of direct children or all descendants, ordered by creation time (newest first by default, `order: oldest` flips it). Optional `states` keeps only those lifecycle states and `excludeStates` drops those states; both filter the candidate set before paging, so pages stay full, and neither filters by default. Self/parent headers are always returned, and `total` reports the filtered-set size. Retains exited agents. |
| `agent_status({agentId,detail?})` | Observes execution, not task success or business outcomes. Also reports `pendingInbound`, the queued messages the target has not read yet. The bounded default omits the frozen profile prompt; `detail: true` returns the full record. |
| `agent_interrupt({agentId})` | Pauses a descendant's current turn, retaining its process, session, descendants and queued input. Queued messages stay in the native queue and are **not** dropped, but the agent does **not** automatically consume them after the interrupt — it stays `idle` until the next message wakes it, at which point the queued messages are delivered and processed together. Because it waits for the child to become idle, it returns after the queue drains; a very long queued turn can outlast the RPC timeout, which is reported as `PI_SUBAGENT_ABORT_PENDING` (pause requested, completion unconfirmed; check `agent_status`) rather than as a failure. Does not undo side effects. |
| `agent_close({agentId})` | Closes a descendant subtree, confirming each process has exited and retaining history. The caller's own completion waits for already-read messages to that subtree are cancelled; unread messages are dropped by lifecycle teardown. |
| `agent_resume({agentId})` | Explicitly reopens a closed descendant with the same ID/session/config, without a model turn. Reopen closed ancestors first. |
| `agent_config({agentId,model?,thinking?})` | Changes the model and/or thinking level of a strict descendant. Open agents update immediately; stopped agents use the new values on their next wake. At least one field is required; this never starts a model turn. Pi may clamp thinking to the target model's supported level, and the observed value is retained. |

Lifecycle (`starting/open/closing/stopped/closed/unknown`) and activity (`idle/generating/tool/compacting/retrying/unknown`) are separate. **Idle does not mean the work succeeded.** Read ordinary assistant responses with agent_read. A message with `expectsReply` creates a per-message reply Watchdog in either direction; a progress message without `replyToMessageId` does not clear it. A final report names the request ID to settle it. When a reply is overdue, the sender receives a diagnostic alert and the request's `replyDueAt` is renewed; no lifecycle state or process is changed. For a profiled agent, `agent_list` and the default `agent_status` view show only the profile name; `agent_status` with `detail` returns the frozen creation-time snapshot, which can differ from the current profile file that `agent_profiles` reads.

Identity prompts use two English lines: `Your Agent ID: <id>` and `Parent Agent ID: <id or null>`. When a profile is set, a third line `Agent Profile: <name>` is appended. They contain only these identifiers; message bodies stay unchanged. The root session appends its identity per turn in `before_agent_start`. Fresh children append fixed identity and a short reminder to read the bundled `agent-coordination` Skill first, then the optional profile label and prompt, at spawn through `--append-system-prompt <file>`, because message-triggered turns do not fire `before_agent_start`. Incoming message content is `[From Agent <sender-id>]` followed by the body. The authenticated runtime determines the sender, not the model. Message IDs and delivery states remain available in structured receipts and queries. Children created with `forkId` receive their new identity only in the appended fork message, not in the spawn-time system additions; normal Pi prompt/tool updates remain append-only.

## Fork a historical agent

Read previous sessions with the `agent-history` skill to discover the root registry and its child Agent IDs/session paths. If an existing result is enough, read it; if the work needs continuation, create your own child from that history:

```ts
agent_create({ name: "Continue investigation", forkId: "full-historical-agent-id", message: "Verify the remaining issue using the existing findings." })
```

`forkId` accepts a full Agent or native Pi session ID, including other projects and trees. Lookup searches the current session directory and Pi's session storage (following `PI_CODING_AGENT_DIR`). Matching Pi timestamped filenames are used as an ID index and their headers are verified; nonstandard names fall back to header scans. Legacy Agent IDs resolve through registry paths only when the target `.jsonl` is present under the searched roots. Detected conflicts are rejected; files outside those locations cannot be found by ID alone. The filename fast path assumes Pi's timestamp/ID mapping, so a copied or renamed timestamp-shaped file whose header ID differs from its suffix may not participate in ambiguity checks.

The new child gets a new Agent/session ID and belongs to the caller. Its header links to the current parent; `agent_status` exposes `fork` provenance with the source ID, session path and leaf. All inherited entries, including system messages, branches and compaction checkpoints, stay unchanged. One appended `pi-subagent-fork` message declares the new `Your Agent ID` and `Parent Agent ID` before new work. Old messages are historical, not pending tasks or reply obligations. Queues, watchdogs, processes and descendant control are not inherited. Other create parameters keep their normal semantics; omitting `message` still starts no model turn.

Forking snapshots persisted history without waking or changing the source. Incomplete JSONL or unresolved tool calls are rejected; retry after the source reaches a safe boundary. Native v3 history is required rather than silently migrating the source. Forking does not roll back shared files or guarantee provider cache hits. This is distinct from opening a native `/fork` as a read-only view of an old tree.

## Agent profiles

For `agent_create` and `agent_config`, `thinking: ""` means no explicit thinking override, even when the provider requires every field. Creation keeps the existing precedence: explicit level, then profile, then the caller’s level only for the same resolved model; otherwise Pi chooses the model default. Configuration leaves thinking unspecified (it does not reset to the parent/default); a real model or thinking change is still required. `off` is an explicit level, not omission.

Profiles are optional and read-only. They use Pi's own resource layout with the standard markdown agent format: YAML frontmatter plus a body. Only **name (the selector), model, thinking, and prompt** are adapted; every other field is ignored.

| Scope | Pi layout |
| --- | --- |
| Project | `<cwd>/.pi/agents/**/*.md`, and `.agents/agents/**/*.md` from `<cwd>` up through the git root |
| User | Pi's agent dir `agents/**/*.md` (default `~/.pi/agent/agents/**/*.md`, follows `PI_CODING_AGENT_DIR`), and `~/.agents/agents/**/*.md` |

Frontmatter uses `name` (required), `description`, `model`, and `thinking`; the body is the prompt. Priority is project over user, `.pi` over `.agents`, and nearer ancestors over farther ones. A model value is used only when it is `provider/id`; aliases such as `sonnet` are ignored and the caller's snapshot applies instead. A `thinking` value is used only when it is one of Pi's levels. The prompt is appended to the child system prompt after the fixed identity and coordination reminder, and is bounded to 32 KiB. Children receive fixed runtime guidance first, then the optional profile label and prompt, at spawn through `--append-system-prompt <file>`, so message-triggered turns get them even though they do not fire `before_agent_start`. The profile name is only a selector: `agent_create` always needs its own `name`, so one profile can create several agents. The resolved model, thinking, and prompt are frozen on the Agent record, so resume never re-reads a changed or deleted profile file. Profiles are configuration, not a sandbox. Without `profile`, the child still receives its identity and coordination-Skill reminder.

## Peer roots (same machine)

Several root Pi sessions on one machine can find each other and exchange messages. Only a **root** has this: a child has no `agent_peers`, `agent_send` from a child still reaches only its ancestors and descendants, and a peer's ID is `AGENT_NOT_FOUND` to it. A peer is not an Agent: it never appears in `agent_list`, the Agents tree, or lifecycle controls, and `agent_read`, `agent_status`, `agent_interrupt`, `agent_close`, `agent_resume` and `agent_config` all return `AGENT_NOT_FOUND` for it.

| Tool | Behavior |
| --- | --- |
| `agent_peers({})` | Root only. Lists other roots on this machine: `agentId`, `name`, `cwd`, `pid`, `ready`, `activity`, `model`. Probes each socket live; a dead or stale one is not listed. |
| `agent_send` | Unchanged parameters. When `agentId` is not in your tree but names a live peer root, it goes to that root with the same `followUp`/`steer`, read confirmation, delivery receipts, `expectsReply`, `replyToMessageId` and reply Watchdog. An unknown ID still returns `AGENT_NOT_FOUND`; a peer seen earlier but now gone records a `failed` send with `PEER_OFFLINE`. |

How it works, with no daemon and no second database:

- **Discovery and transport use the socket every root already has** (`<tmpdir>/pi-subagent/<rootSessionId>.sock`). A connection's first frame decides its role: `hello` is a child's authentication as before, a `peer_*` frame is a one-request peer connection with no Agent identity. A `peer_*` frame on an authenticated child connection drops that connection. `agent_peers` scans the directory and probes each socket with `peer_info`; the socket file name must match the answer.
- **Each root stores its own copy of a message** in its own registry, with the same `messageId`: outbound on the sender, inbound on the receiver. The peer is recorded in a `peer` field, not as an Agent. All delivery states, the read time, replies and restore reuse the normal message path.
- **Read receipts are automatic.** When the receiver's session reads a message, the plugin sends `peer_delivered` back, retrying while the process lives. If every receipt is lost, the peer's reply carrying `replyToMessageId` is itself read evidence and clears the sender's Watchdog.
- **Only the sender is timed.** The receiver mirrors `expectsReply` but never alerts. An offline receiver still makes the sender's Watchdog fire.
- **One inbox.** Peer mail queues, batches and displays together with child mail, labelled `<name> · peer`. A lone root shows a `↓N` badge on `Self` while mail is queued; click it or press `m` to open the Message Box.
- **Safety rails:** peer sockets are used only when `<tmpdir>/pi-subagent/` is a real directory owned by you with no group/other access (otherwise peers are off with `PEER_DIRECTORY_UNSAFE`). Receivers rate-limit by claimed sender (20/min) and globally (60/min). Set `PI_SUBAGENT_PEERS=0` to disable peers: the root stops answering and is not discoverable.

**This is not a security boundary.** A peer's name and working directory are self-claimed, and any process of the same user can speak the socket protocol, including a command run by a child. Child isolation applies to the official tools and the authenticated child channel only. A peer's message is a request from another session, never user authorization. Messages from a peer are an extra prompt-injection surface; the envelope marks them `origin: peer root (claimed)`. A session that wrote peer messages cannot be restored by an older version of this plugin.

## TUI viewer

Fixed UI labels use short English text; agent names and message bodies stay unchanged. The persistent `Agents` card and `/agents` share the same filtered tree component, including descendants, in registry order. The card has a five-row scrollable viewport rather than a `+ N more` row; `/agents` provides a larger viewport with keyboard navigation and filters. The card stays hidden until the current agent is registered and the filtered tree has a relationship to show. Names use short IDs only to disambiguate duplicates; `Self` remains the current session. Closed agents are hidden by default in live sessions, while historical forks start unfiltered.

`Self` is a relationship anchor: it shows no model, state or details panel, and clicking it or pressing Enter opens nothing. The one exception is its own inbox: while mail (from a child, a parent or a peer root) is queued, the row carries a `↓N` badge, and clicking the badge or pressing `m` opens its Message Box. A lone root with queued mail also shows the card, since otherwise the mail would have no way in. Other agents occupy one line: name, model/thinking, lifecycle/activity, current tool name or a public text preview capped at 10 characters, time in that state, nearest receiver-side reply deadline (`WD`, or `WD×N`), and queued inbound count. Width constraints trim details first. Tool details are shown in a compact form, including the Bash command; hidden reasoning is never shown. Streaming previews are ephemeral and refreshed once per second, not persisted per token. Historical views omit live clocks; old records without a transition timestamp omit duration. Compact cards hide the filter label and controls; `/agents` retains them.

In Pi fullscreen mode (`pi --tui-mode fullscreen`), scroll over the card to browse and click an agent to open its details directly. Click the `↓N` badge to open its **Message Box**: pending inbound messages in Pi-style cards, with sender, delivery mode and full Markdown bodies. Press `e` to show message IDs, timestamps and endpoint IDs; these technical fields are hidden by default. This includes accepted messages in both the message-box window and the native queue, and updates as messages are read or dropped. The badge is dim while busy and warning while idle. The widget never takes keyboard focus from the editor. Regular mode leaves mouse input and scrollback to the terminal; the non-interactive card shows `/agents to view all` instead of click/scroll hints. Open `/agents` first, then use arrow keys, Enter and `m`; embedded relations use Tab to enter keyboard navigation.

Incoming and outgoing messages share a direction, receipt, and body layout without duplicate call/result output. Incoming messages use Pi's native message-card background and the same padding as tool cards. Other tools use dedicated templates such as `Create Review · idle` and `Status Review · tool`. Use Pi's expand key, `Ctrl+O` by default, to view long messages and tool results.

Enter `/agents` to open a read-only agent tree. Each row shows one current state; `↑↓` selects, `←→` collapses or moves between parent and child, `f` opens the state filter, and `Esc` closes. Press `Enter` (or click a row) to stack a detail panel above the tree; `m` opens the selected agent's Message Box:

- The top shows basic info: name and state, ID, model, thinking level, profile, parent/children, cwd, and any stop reason or last turn error.
- The bottom shows the agent's conversation in time order, initially anchored at the newest entry. User and assistant text uses Pi's native message components. Tool calls and results share Pi's `ToolExecutionComponent`, with built-in renderers for bash/read/write/edit/find/grep/ls and this extension's coordination templates. Edit diffs come only from recorded results, never the current filesystem. Unknown tools use generic cards. Existing history truncation and hidden-reasoning exclusions still apply.
- When there is enough space (at least 28 terminal rows), an embedded Agents viewport shows the viewed agent and descendants. Click to browse deeper, or Tab into this viewport for keyboard navigation. Esc returns to the previous view. This is component reuse, not a child TUI mirror: third-party widgets, footers, overlays and custom renderers are not replayed.
- `↑↓` scrolls a line, `PageUp/PageDown` pages, `Home/End` jumps to the earliest/latest, `e` expands technical fields and tool payloads, `m` opens the agent's Message Box, and `r` re-reads. The `Inbound` header is also clickable; the mouse wheel scrolls the conversation. Scrolling to the top backfills the previous page. `Esc` returns to the tree; press it again to close. In Pi's regular TUI mode the terminal or tmux may consume `PageUp`/`PageDown` for its own scrollback, so `↑↓` is the reliable line key.
- The list is strictly read-only: no editing, sending, or lifecycle controls. Delivery-state updates collapse into one message row, and per-activity heartbeats never enter the dialog; lifecycle milestones stay.
- While an agent is working the panel refreshes automatically. When pinned to the bottom, new entries follow; after you scroll up, your position stays and the status line shows `↓ N new`.

`f` opens a filter panel under the tree with one tri-state row per lifecycle state: `any`, `only`, or `hide`. Space or Enter cycles the selected row, `x` clears every row, and `Esc` returns to the tree. The semantics match `agent_list`'s `states` and `excludeStates`, so `only` selects states and `hide` drops them; a single row cannot express both at once. Live sessions start at `hide closed`, and forks start unfiltered because a fork can be entirely closed. The title always reports the filter (`filter · hide closed`, `filter · all`).

Filtering prunes the tree and nothing else. A non-matching node stays as dim context while it still holds a visible descendant, so `only` filters never orphan a match, and collapsing hides descendants rather than a whole matching subtree. Changing the filter moves the selection to itself, its nearest matching ancestor, or the first visible match, so the tree shows exactly the filter result; a node that changes state under the selection stays visible until the selection moves. When nothing matches, the tree reports `No agents match the filter · f to change`. Filters live with the open viewer: no persistence and no effect on tool calls.

Navigation follows Pi's keybindings, and the panels show the actual bindings. Selecting a child only changes what you view. It does not switch sessions, wake the agent, or change model context. Tool output retains its call-time snapshot; use the overview and viewer for live state. Idle is not success, and a read receipt is not completed work. Forks are marked as read-only history.

History is paginated on demand; only a working agent is polled, and polling is gated by file mtime/size and registry growth. Native reads still read whole files and retain their content truncation limits. See the [TUI validation record](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/tui.md) for implementation and terminal checks.

## RPC host status (T3 Code)

In RPC mode, the root publishes a plain-text `pi-subagent` entry through Pi's `setStatus()` bridge. T3 Code displays it in its Pi status area, for example:

```text
Pi · Agents: 3 total (2 active, 1 idle) | Replies: 1 pending
```

The summary includes all non-closed descendants, not the root or peer sessions. `Agents` shows the total with mutually exclusive activity/lifecycle counts in parentheses when states are mixed; a single state is shortened to, for example, `Agents: 2 active` or `Agents: 3 idle | Replies: 1 pending`. The separate `Replies` group counts pending reply requests, not additional agents: one agent can owe multiple replies, and requests in either direction count until completed, cancelled, dropped or failed. When present, `Error history: 1 agent` (or `N agents`) counts agents with retained turn/runtime error evidence, not necessarily current failures or additional agents. Reply and error groups are omitted when their counts are zero. Idle is not task completion; stopped and unknown agents keep their own labels.

Updates are event-driven, coalesced and deduplicated, including while the root is idle. The entry clears when no descendants remain visible and on session shutdown/replacement. Historical forks, print and JSON modes do not publish live status. The TUI and RPC views share read-only execution classification and pending-reply projection; root extension hooks and child RPC events share activity mapping. Their host adapters remain separate, and the existing TUI tree is unchanged. This is a status summary, not a T3 task card, child thread or expandable agent tree; it requires no tool renaming or T3 patch.

When running in RPC mode under T3 Code (`T3CODE_THREAD_ID` set), the root also runs an event-driven 20-minute idle keepalive (`pi-subagent-t3-keepalive`, independent of each message's `replyWithinMs` watchdog) so T3's 30-minute idle session reclamation does not kill the root Pi process while descendants are still working. It stays armed only while at least one non-closed descendant is active (`generating`, `tool`, `compacting`, `retrying`, `starting`, `closing`) or `open` with an unanswered in-tree `expectsReply` request owed by that descendant (for example an `open` + `idle` child waiting on a background tmux task). Open idle descendants with no pending incoming reply obligation, stopped/closed/unknown descendants, upward requests owed by the root, peer requests, and historical forks do not keep the session alive. In-process reloads preserve the existing idle deadline.

## Recovery and boundaries

Reopen the original root session with Pi's native session picker. Recovery and agent_list do not start children. Sending a new message to a stopped target lazily wakes the necessary ancestors and target, retaining their IDs, sessions, and configuration. Ancestors do not take extra model turns. Sending cannot reopen a closed agent, and an unknown state prevents duplicate spawning. A native Pi session fork is a read-only historical view, not a new owner of the original tree. `agent_create({ forkId })` instead creates an independent child in the caller's tree.

- Message status: `accepted` = sent and queued, not yet read (the only non-terminal state); `delivered` = the recipient's session flushed the message (read-confirmed); `dropped` = the recipient ended (close/exit) before reading it; `failed` = a hard transport/rejection failure; `unknown` = restart recovery or an undeterminable delivery. A send waits up to ~5s and returns `delivered` inline when the read lands inside the window, otherwise `accepted`; a hard `failed` is returned inline too. A later `delivered` or `dropped` outcome arrives as a delivery-receipt system message that wakes the sender (message id + sender → recipient + outcome, no body). Only `unknown` is not automatically replayed and must be inspected.

- Reload keeps live subagents. Pi's `/reload` in the TUI, `/reload-runtime` (the entry point for RPC hosts such as T3 Code, which have no built-in `/reload`), or any extension's `ctx.reload()` hands each open child to the reloaded root as plain data: processes, sessions, IDs and unread messages stay, and the root then asks every child to reload its own extensions once its current turn ends. If any child is mid-transition (starting, closing, unconfirmed) the reload falls back to stopping the subtree, as a quit does; those children restart with the new code on their next message. Child stdio uses FIFOs in a per-root private temp directory, so this is POSIX only.
- Inbound messages with the same delivery mode coalesce into one batch envelope. Each member keeps its sender, message ID and reply correlation, and the UI renders separate cards. Idle arrivals wake a run. While busy, the plugin retains messages outside Pi's native queues: `steer` enters context at the next safe turn boundary, and `followUp` waits for the run's natural end. A unique envelope ID confirms the active-session commit before acknowledging members individually; this confirms session consumption, not that the model acted on the message. Native Escape and `agent_interrupt` pause unread mail without starting another run; the next explicit run or new arrival resumes delivery. This buffer belongs to the live session and is disposed on shutdown or reload; old unconfirmed registry records are not automatically replayed.
- Pi currently exposes no idle event after successful manual compaction, or completion/error callback for a wake deferred from `agent_settled`. Mail arriving during manual compaction, or a deferred wake whose preflight fails before `before_agent_start`, may require a new user prompt to resume. Ordinary idle-launch failures retain unconfirmed payloads for recovery on the next run.
- Each child is a Pi-native session: Pi allocates its id and `<timestamp>_<sessionId>.jsonl` file name inside the root session's directory, and the child's `agentId` is that same session id. The header's `parentSession` points at the direct parent's session file, so `/resume` nests subagent sessions under their parent, and the native session name is `subagent: <name>`. Child sessions are therefore visible to the picker and to `pi -c`; opening one directly refuses takeover (`PI_SUBAGENT_CHILD_SESSION_OPENED`), because the root extension checks the child session marker (`pi-subagent.child.v1` / `pi-subagent-fork`, plus legacy `.system.md` and ancestor registry fallback) while still allowing ordinary Pi forks or worktree handoffs that only carry `parentSession` and have no copied subagent registry to start as writable roots. If a child session file is deleted and later rebuilt by a bare append (no header), startup rejects it with `PI_SUBAGENT_CHILD_SESSION_INVALID`. Sessions written before this layout keep the Pi session id and path they were created with; the recorded session path stays authoritative, so an id mismatch does not block a resume, and old children remain startable. The spawn-time system-prompt file is `<child>.system.md`. The registry stays in the root's native custom entries; the root's owner marker sits beside the root session file.
- The sole registry is the root's native Pi custom entries. Each child has its own native Pi session; there is no second database or relationship log. Legacy v1 Agent/Message records are projected read-only. Task history is not executed or converted into new messages, and old files are not rewritten for migration.
- Every descendant must exit when a parent process exits. Cleanup uses core close, native RPC disconnect, and each child's watchdog, with no reaper, guardian, or daemon. A failed strict lifecycle test is reported as a failure, not made to pass by manually killing processes.
- Children run as full Pi sessions: they load the same extensions, skills, prompt templates, themes, and project context as a normal session under the same project-trust rules, with the managed child extension and bundled skill added on top. They do not copy the parent's conversation unless explicitly selected with `forkId`. This is not a filesystem or permission sandbox: children retain the host user's permissions.
- Reads exclude hidden reasoning, raw RPC/authentication data, and token streams. Visible tool output can still contain sensitive text printed by the user; this is not a general-purpose redactor. Pages contain at most 100 items with content truncation. Native history is still read as a whole file.
- Agent and message history has no cumulative count quota: closed agents and old messages do not prevent new work or session restoration. History is not automatically deleted. Input-size checks and query pagination remain; very large histories can still increase memory use and restore/read time.
- A child tool's AbortSignal cancels only its local bridge wait, not an operation already accepted by the root. Check receipts/history before retrying.
- After a lifecycle persistence failure, the manager refuses further coordination but still attempts to clean up all owned processes. It cannot claim that state records were updated.
- A root's owner marker is created exclusively and released on normal shutdown. A crash may leave `<root-session-file>.pi-subagent-owner`. On `ROOT_OWNER_CONFLICT`, confirm the original owner and all descendants have exited and no other owner exists. The user must then explicitly handle that one marker. Do not bulk-delete markers or native sessions.
- Native append provides no fsync or cross-file transaction. There is no guarantee of power-loss durability, exactly-once delivery, or model compliance with messages.

## Documentation and validation

Local validation evidence, native sessions, and logs live in the Git-ignored `.local/` directory and are not distributed. Documentation uses repository-relative paths or explicit placeholders, not personal home directories, device mount paths, credentials, or local configuration from other projects.

The detailed documents below are currently in Chinese:

- [Requirements](https://github.com/ttttmr/pi-subagent/blob/main/docs/requirements.md) · [Design](https://github.com/ttttmr/pi-subagent/blob/main/docs/design.md) · [Implementation plan](https://github.com/ttttmr/pi-subagent/blob/main/docs/remove-task-plan.md) · [Validation roadmap](https://github.com/ttttmr/pi-subagent/blob/main/docs/roadmap.md)
- [Implementation index](https://github.com/ttttmr/pi-subagent/blob/main/docs/implementation-plan.md) · [TUI design and implementation](https://github.com/ttttmr/pi-subagent/blob/main/docs/tui-plan.md) · [Pi API research](https://github.com/ttttmr/pi-subagent/blob/main/docs/pi-research.md) · [External approaches](https://github.com/ttttmr/pi-subagent/blob/main/docs/research/comparison.md)
- [Agent-only validation and review](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/agent-only.md) · [Agent profile validation](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/profiles.md) · [Legacy validation record (historical)](https://github.com/ttttmr/pi-subagent/blob/main/docs/validation/implementation.md)

Real-model tests in this project must use **`openai-codex/gpt-5.6-luna` / `high`**, verified against actual native metadata, with at most three concurrent participants (R/A/C) and no fallback model. This is a project validation constraint, not a hardcoded model default for end users.

## License

[MIT](LICENSE)
