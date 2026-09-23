import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createForkedChildSession, resolveAgentForkSession, AGENT_FORK_MESSAGE_TYPE } from "../src/native/fork-session.ts";
import { createChild } from "../src/extension.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { AgentManager } from "../src/core/manager.ts";
import { StateCore, decodeAgentRecord } from "../src/core/state.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";
import type { AgentRecord, AgentRuntime, NativeEntry } from "../src/core/types.ts";

const timestamp = "2026-01-01T00:00:00.000Z";
function entry(id: string, parentId: string | null, fields: Record<string, unknown>): NativeEntry { return { id, parentId, timestamp, ...fields } as NativeEntry; }
const history = [
  entry("s", null, { type: "message", message: { role: "system", content: "Your Agent ID: old-agent\nParent Agent ID: old-parent", timestamp: 1 } }),
  entry("u", "s", { type: "message", message: { role: "user", content: "Remember the finding: 42", timestamp: 2 } }),
  entry("a", "u", { type: "message", message: { role: "assistant", content: [{ type: "text", text: "The result is 42" }], stopReason: "stop", timestamp: 3 } }),
];
function sourceFile(dir: string, id = "old-agent", entries: NativeEntry[] = history, name = `${id}.jsonl`): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  // Whitespace is deliberate: inherited entries are not reserialized.
  writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: dir })}\n${entries.map((item) => ` ${JSON.stringify(item)} `).join("\n")}${entries.length ? "\n" : ""}`);
  return path;
}
function lines(path: string): Record<string, any>[] { return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)); }
async function temporary(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-subagent-fork-")));
  try { await run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function forkInput(dir: string, source: string) { return { forkId: "old-agent", sourceFile: source, cwd: dir, sessionDir: dir, parentSession: join(dir, "new-root.jsonl"), parentAgentId: "new-parent" }; }

test("fork resolves full IDs across projects, arbitrary native filenames, and rejects ambiguity", () => temporary(async (dir) => {
  const one = join(dir, "project-one"), two = join(dir, "project-two");
  const source = sourceFile(one, "old-agent", history, "custom.jsonl");
  mkdirSync(two);
  const input = { sessionDir: two, sessionRoots: [dir] };
  assert.equal(await resolveAgentForkSession("old-agent", input), source);
  await assert.rejects(resolveAgentForkSession("old", input), /FORK_SOURCE_NOT_FOUND/);
  await assert.rejects(resolveAgentForkSession("../old-agent", input), /FORK_ID_INVALID/);
  sourceFile(two);
  await assert.rejects(resolveAgentForkSession("old-agent", input), /FORK_SOURCE_AMBIGUOUS/);
}));

test("timestamped Pi session filenames locate UUID IDs and custom names keep the header fallback", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const nativeId = "123e4567-e89b-12d3-a456-426614174000";
  const source = sourceFile(project, nativeId, history, `2026-01-01T00-00-00.000Z_${nativeId}.jsonl`);
  sourceFile(project, "other-session-id", history, `2026-01-01T00-00-01.000Z_${nativeId}.jsonl`);
  assert.equal(await resolveAgentForkSession(nativeId, { sessionDir: join(dir, "caller"), sessionRoots: [project] }), source);

  const customId = "223e4567-e89b-12d3-a456-426614174001";
  const customSource = sourceFile(project, customId, history, "custom-session-name.jsonl");
  sourceFile(project, "other-session-id", history, `2026-01-01T00-00-02.000Z_${customId}.jsonl`);
  assert.equal(await resolveAgentForkSession(customId, { sessionDir: join(dir, "caller"), sessionRoots: [project] }), customSource);
}));

test("standard filename matches still check arbitrary custom names for duplicate IDs", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const id = "423e4567-e89b-12d3-a456-426614174003";
  sourceFile(project, id, history, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  sourceFile(project, id, history, "archive.jsonl");
  await assert.rejects(resolveAgentForkSession(id, { sessionDir: join(dir, "caller"), sessionRoots: [project] }), /FORK_SOURCE_AMBIGUOUS/);
}));

test("timestamped filenames do not make incomplete headers valid fork sources", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const id = "523e4567-e89b-12d3-a456-426614174004";
  mkdirSync(project);
  writeFileSync(join(project, `2026-01-01T00-00-00.000Z_${id}.jsonl`), JSON.stringify({ type: "session", version: 3, id }));
  await assert.rejects(resolveAgentForkSession(id, { sessionDir: join(dir, "caller"), sessionRoots: [project] }), /FORK_SOURCE_NOT_FOUND/);
}));

test("custom suffix-matching paths cannot mask a standard session ID collision", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const id = "323e4567-e89b-12d3-a456-426614174002";
  sourceFile(project, id, history, `custom_${id}.jsonl`);
  sourceFile(project, id, history, "2026-01-01T00-00-00.000Z_other-session-id.jsonl");
  await assert.rejects(resolveAgentForkSession(id, { sessionDir: join(dir, "caller"), sessionRoots: [project] }), /FORK_SOURCE_AMBIGUOUS/);
}));

test("legacy fork ID resolves the registry path and never assumes agent ID equals native session ID", () => temporary(async (dir) => {
  const source = sourceFile(dir, "native-old-id");
  const record = { agentId: "agent_legacy", name: "Legacy", parentAgentId: "r", rootSessionId: "r", childSessionFile: source, cwd: dir, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  sourceFile(dir, "r", [entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "r", sequence: 1, recordType: "agent", data: record } })]);
  assert.equal(await resolveAgentForkSession("agent_legacy", { sessionDir: dir, sessionRoots: [] }), source);
  rmSync(source);
  await assert.rejects(resolveAgentForkSession("agent_legacy", { sessionDir: dir, sessionRoots: [] }), /FORK_SOURCE_MISSING/);
}));

test("legacy registry scanning reads root sessions, not large child transcripts", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const root = sourceFile(project, "root", [], "root.jsonl");
  const agentId = "agent_child_record";
  const source = join(project, "native-source.jsonl");
  writeFileSync(source, `${JSON.stringify({ type: "session", version: 3, id: "native-source", timestamp, cwd: project, parentSession: root })}\n${history.map((item) => JSON.stringify(item)).join("\n")}\n`);
  const record = { agentId, name: "Child", parentAgentId: "root", rootSessionId: "root", childSessionFile: source, cwd: project, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  const registry = entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "root", sequence: 1, recordType: "agent", data: record } });
  const childRegistry = join(project, "child.jsonl");
  writeFileSync(childRegistry, `${JSON.stringify({ type: "session", version: 3, id: "child", timestamp, cwd: project, parentSession: root })}\n${JSON.stringify(registry)}\n${"x".repeat(1024 * 1024)}\n`);
  writeFileSync(join(project, "malformed-child.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "malformed-child", timestamp, cwd: project, parentSession: {} })}\n${JSON.stringify(registry)}\n`);
  await assert.rejects(resolveAgentForkSession(agentId, { sessionDir: project, sessionRoots: [] }), /FORK_SOURCE_NOT_FOUND/);
}));

test("legacy registry stream resumes after discarding an oversized line", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const source = sourceFile(project, "native-stream-source", history, "native-stream-source.jsonl");
  const agentId = "agent_stream";
  const record = { agentId, name: "Streamed", parentAgentId: "root", rootSessionId: "root", childSessionFile: source, cwd: project, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  const registry = entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "root", sequence: 1, recordType: "agent", data: record } });
  const root = join(project, "root.jsonl");
  writeFileSync(root, `${JSON.stringify({ type: "session", version: 3, id: "root", timestamp, cwd: project })}\n${"x".repeat(1024 * 1024 + 1)}\n${JSON.stringify(registry)}\n`);
  assert.equal(await resolveAgentForkSession(agentId, { sessionDir: project, sessionRoots: [] }), realpathSync(source));
}));

test("legacy registry paths outside searched roots cannot redirect a fork", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const outside = sourceFile(join(dir, "outside"), "outside-native", history, "outside-native.jsonl");
  const agentId = "agent_external";
  const record = { agentId, name: "External", parentAgentId: "root", rootSessionId: "root", childSessionFile: outside, cwd: dir, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  const registry = entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "root", sequence: 1, recordType: "agent", data: record } });
  sourceFile(project, "root", [registry], "root.jsonl");
  await assert.rejects(resolveAgentForkSession(agentId, { sessionDir: project, sessionRoots: [] }), /FORK_SOURCE_NOT_FOUND/);
}));

test("current in-memory Agent records can retain custom paths outside the search roots", () => temporary(async (dir) => {
  const caller = join(dir, "caller");
  mkdirSync(caller);
  const source = sourceFile(join(dir, "custom-store"), "native-current");
  const agent: AgentRecord = { agentId: "agent_current", name: "Current", parentAgentId: null, rootSessionId: "root", childSessionFile: source, cwd: dir, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  assert.equal(await resolveAgentForkSession(agent.agentId, { sessionDir: caller, sessionRoots: [], agents: [agent] }), realpathSync(source));
}));

test("live ambiguity takes precedence over stale registry paths", () => temporary(async (dir) => {
  const project = join(dir, "project");
  const id = "agent_stale";
  sourceFile(project, id, history, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  sourceFile(project, id, history, "archive.jsonl");
  const record = { agentId: id, name: "Stale", parentAgentId: "root", rootSessionId: "root", childSessionFile: join(project, "deleted.jsonl"), cwd: project, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  const registry = entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "root", sequence: 1, recordType: "agent", data: record } });
  sourceFile(project, "root", [registry], "root.jsonl");
  await assert.rejects(resolveAgentForkSession(id, { sessionDir: project, sessionRoots: [] }), /FORK_SOURCE_AMBIGUOUS/);
}));

test("legacy Agent IDs remain ambiguous when a native session uses the same ID", () => temporary(async (dir) => {
  const id = "agent_collision";
  const legacySource = sourceFile(dir, "legacy-native-id", history, "legacy-child.jsonl");
  sourceFile(dir, id, history, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
  const record = { agentId: id, name: "Legacy", parentAgentId: "root", rootSessionId: "root", childSessionFile: legacySource, cwd: dir, state: "closed", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
  const registry = entry("reg", null, { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "root", sequence: 1, recordType: "agent", data: record } });
  sourceFile(dir, "root", [registry], "root.jsonl");
  await assert.rejects(resolveAgentForkSession(id, { sessionDir: dir, sessionRoots: [] }), /FORK_SOURCE_AMBIGUOUS/);
}));

test("fork creates new identity and parent, keeps historical bytes, appends exactly one identity transition", () => temporary(async (dir) => {
  const source = sourceFile(dir);
  const original = readFileSync(source, "utf8");
  const result = await createForkedChildSession(forkInput(dir, source));
  assert.notEqual(result.sessionId, "old-agent");
  assert.equal(readFileSync(source, "utf8"), original);
  const copied = readFileSync(result.sessionFile, "utf8");
  const body = original.slice(original.indexOf("\n") + 1);
  assert.ok(copied.slice(copied.indexOf("\n") + 1).startsWith(body));
  const parsed = lines(result.sessionFile);
  assert.equal(parsed[0]!.id, result.sessionId);
  assert.equal(parsed[0]!.parentSession, join(dir, "new-root.jsonl"));
  assert.deepEqual(parsed.slice(1, -1), lines(source).slice(1));
  assert.equal(parsed.length, lines(source).length + 1);
  const transition = parsed.at(-1)!;
  assert.equal(transition.customType, AGENT_FORK_MESSAGE_TYPE);
  assert.equal(transition.parentId, "a");
  assert.match(transition.content, new RegExp(`Your Agent ID: ${result.sessionId}\\nParent Agent ID: new-parent`));
  assert.doesNotMatch(transition.content, /Root Session ID/);
  assert.deepEqual(transition.details.fork, result.fork);
  const restored = SessionManager.open(result.sessionFile);
  const messages = restored.buildSessionContext().messages;
  assert.equal(messages[0]!.role, "system");
  assert.deepEqual(restored.getEntries().slice(0, -1), history);
  assert.equal((messages.at(-1) as { customType: string }).customType, AGENT_FORK_MESSAGE_TYPE);
  assert.equal(readFileSync(source, "utf8"), original);

  const second = await createForkedChildSession({ ...forkInput(dir, result.sessionFile), forkId: result.sessionId });
  assert.deepEqual(lines(second.sessionFile).slice(1, -1), parsed.slice(1));
  assert.equal(second.fork.agentId, result.sessionId);
}));

test("fork preserves branches and compaction checkpoints, including old system identity", () => temporary(async (dir) => {
  const checkpoint = { role: "system", content: "Your Agent ID: old-agent", timestamp: 4 };
  const entries = [...history,
    entry("abandoned", "a", { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "abandoned-call", name: "bash", arguments: {} }], stopReason: "toolUse", timestamp: 4 } }),
    entry("compact", "a", { type: "compaction", summary: "Finding is 42", firstKeptEntryId: "u", tokensBefore: 100, systemMessage: checkpoint }),
  ];
  const source = sourceFile(dir, "old-agent", entries);
  const result = await createForkedChildSession(forkInput(dir, source));
  const sm = SessionManager.open(result.sessionFile);
  assert.deepEqual(sm.getEntries().slice(0, -1), entries);
  const sourceContext = SessionManager.open(source).buildSessionContext().messages;
  assert.deepEqual(sm.buildSessionContext().messages.slice(0, -1), sourceContext);
}));

test("fork rejects incomplete tool boundaries, partial JSONL and invalid ancestry before creating a file", () => temporary(async (dir) => {
  const call = entry("call", "a", { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash", arguments: {} }], stopReason: "toolUse" } });
  const source = sourceFile(dir, "old-agent", [...history, call]);
  const before = readdirSync(dir);
  await assert.rejects(createForkedChildSession(forkInput(dir, source)), /FORK_SOURCE_INCOMPLETE/);
  assert.deepEqual(readdirSync(dir), before);
  writeFileSync(source, `${readFileSync(source, "utf8")}{"type":`);
  await assert.rejects(createForkedChildSession(forkInput(dir, source)), /FORK_SOURCE_INCOMPLETE/);
  sourceFile(dir, "old-agent", [entry("bad", "missing", { type: "session_info", name: "bad" })]);
  await assert.rejects(createForkedChildSession(forkInput(dir, source)), /FORK_SOURCE_INVALID/);
  sourceFile(dir, "old-agent", [...history, call, entry("result", "call", { type: "message", message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [] } })]);
  await createForkedChildSession(forkInput(dir, source));
}));

test("fork safety follows native compaction retention instead of forgetting unresolved calls", () => temporary(async (dir) => {
  const call = entry("call", "a", { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pending-tool", name: "bash", arguments: {} }], stopReason: "toolUse" } });
  const compact = entry("compact", "call", { type: "compaction", summary: "History", firstKeptEntryId: "call", tokensBefore: 100 });
  const source = sourceFile(dir, "old-agent", [...history, call, compact]);
  await assert.rejects(createForkedChildSession(forkInput(dir, source)), /FORK_SOURCE_INCOMPLETE/);

  // A call truly summarized away is not part of the resumed model context.
  const kept = entry("kept", "call", { type: "message", message: { role: "user", content: "Start different work", timestamp: 4 } });
  sourceFile(dir, "old-agent", [...history, call, kept, entry("compact", "kept", { type: "compaction", summary: "Previous call abandoned", firstKeptEntryId: "kept", tokensBefore: 100 })]);
  const result = await createForkedChildSession(forkInput(dir, source));
  assert.deepEqual(SessionManager.open(result.sessionFile).buildSessionContext().messages.slice(0, -1), SessionManager.open(source).buildSessionContext().messages);
}));

test("fork provenance survives registry restoration without importing old agents or messages", () => temporary(async (dir) => {
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "pi-home");
  let manager: AgentManager | undefined;
  try {
    const sourceDir = join(dir, "pi-home", "sessions", "other-project");
    const oldAgent = { agentId: "old-agent", name: "Old root", parentAgentId: null, rootSessionId: "old-agent", childSessionFile: join(sourceDir, "old-agent.jsonl"), cwd: dir, state: "open", activity: "idle", createdAt: timestamp, updatedAt: timestamp };
    const oldMessage = { messageId: "old-request", fromAgentId: "old-agent", toAgentId: "old-agent", text: "Old task", delivery: "followUp", status: "accepted", expectsReply: true, createdAt: timestamp, updatedAt: timestamp };
    const registry = [
      entry("old-agent-record", "a", { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "old-agent", sequence: 1, recordType: "agent", data: oldAgent } }),
      entry("old-message-record", "old-agent-record", { type: "custom", customType: "pi-subagent.state.v1", data: { version: 2, kind: "pi-subagent-state", rootSessionId: "old-agent", sequence: 2, recordType: "message", data: oldMessage } }),
    ];
    const source = sourceFile(sourceDir, "old-agent", [...history, ...registry]);
    const initial = readFileSync(source, "utf8");
    const starts: AgentRecord[] = [];
    let sends = 0;
    const runtime: AgentRuntime = {
      start: async (agent) => { starts.push(agent); return { sessionFile: agent.childSessionFile, observedAt: timestamp }; },
      send: async (agent) => { sends++; assert.equal(lines(agent.childSessionFile).at(-1)!.customType, AGENT_FORK_MESSAGE_TYPE); return { delivered: true }; },
      abort: async () => ({ accepted: true, observedAt: timestamp }), close: async () => ({ exited: true, observedAt: timestamp }), onLifecycleEvent: () => () => {},
    };
    const port = new FakeNativeStatePort({ rootSessionId: "new-root" });
    manager = new AgentManager(port, { create: () => runtime });
    manager.registerRoot({ agentId: "new-parent", name: "Root", cwd: dir, childSessionFile: join(dir, "root.jsonl") });
    const ctx = { cwd: dir, sessionManager: { getSessionDir: () => dir } } as unknown as ExtensionContext;
    const result = await createChild(manager, ctx, "new-parent", { name: "Continued", forkId: "old-agent" }, "Continue from the finding");
    const child = manager.state.getAgent(result.agent.agentId)!;
    assert.deepEqual(child.fork, { agentId: "old-agent", sessionFile: source, entryId: "old-message-record" });
    assert.deepEqual(lines(child.childSessionFile).slice(1, -1), lines(source).slice(1));
    assert.equal(child.rootSessionId, "new-root");
    assert.equal(child.parentAgentId, "new-parent");
    assert.ok(starts.some((item) => item.agentId === child.agentId));
    const restored = new StateCore(port);
    assert.equal(restored.getAgents().length, 2);
    assert.equal(restored.getMessages().length, 1);
    assert.equal(restored.getMessage("old-request"), undefined);
    assert.equal(restored.getAgent("old-agent"), undefined);
    await assert.rejects(manager.send({ fromAgentId: child.agentId, toAgentId: "old-agent", text: "Should not reach source" }), /AGENT_NOT_FOUND/);
    assert.deepEqual(restored.getAgent(child.agentId)!.fork, child.fork);
    assert.equal(readFileSync(source, "utf8"), initial);
    assert.equal(decodeAgentRecord({ ...child, fork: { agentId: "old-agent" } }, 2), undefined);
    const idle = await createChild(manager, ctx, child.agentId, { name: "Idle fork", forkId: "old-agent" });
    assert.equal(sends, 1);
    assert.equal(idle.message, undefined);
    assert.equal(idle.agent.parentAgentId, child.agentId);
    const idleRecord = manager.state.getAgent(idle.agent.agentId)!;
    assert.equal(lines(idleRecord.childSessionFile)[0]!.parentSession, child.childSessionFile);

    // Failure before registry acceptance leaves no orphan snapshot and cannot touch the source.
    await manager.close(child.agentId);
    const filesBefore = readdirSync(dir).sort();
    await assert.rejects(createChild(manager, ctx, child.agentId, { name: "Rejected fork", forkId: "old-agent" }), /AGENT_CLOSED/);
    assert.deepEqual(readdirSync(dir).sort(), filesBefore);
    assert.equal(readFileSync(source, "utf8"), initial);
  } finally {
    manager?.dispose();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
  }
}));

test("child bridge carries forkId and rejects malformed source identifiers", () => {
  const request = { type: "child_create", requestId: "q", parentAgentId: "p", config: { name: "Fork", forkId: "source-id" } };
  assert.equal(isBridgeMessage(request), true);
  for (const forkId of ["", 1, "x".repeat(257)]) assert.equal(isBridgeMessage({ ...request, config: { name: "Fork", forkId } }), false);
});
