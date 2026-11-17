import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { createChildSessionFile, ensureChildSessionFile } from "../src/native/child-session.ts";
import { normalizeAgentArgs } from "../src/tool-contract.ts";
import rootExtension, { createChild, resolveRootAgentId } from "../src/extension.ts";
import type { AgentRecord, AgentRuntime, RuntimeLifecycleEvent, RuntimeObservation } from "../src/core/types.ts";

function withTmpDir<T>(run: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-child-session-"));
  try { return run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function firstLine(path: string): string { return readFileSync(path, "utf8").split("\n")[0]!; }

test("child sessions are Pi-native: the id and file name come from Pi and the header links the parent", () => withTmpDir((dir) => {
  const parentSession = join(dir, "root.jsonl");
  const { sessionId, sessionFile } = createChildSessionFile({ cwd: dir, sessionDir: dir, parentSession });
  assert.match(sessionId, /^[A-Za-z0-9][A-Za-z0-9._-]*[A-Za-z0-9]$/);
  assert.equal(basename(sessionFile).endsWith(`_${sessionId}.jsonl`), true);
  const header = JSON.parse(firstLine(sessionFile)) as Record<string, unknown>;
  assert.equal(header.type, "session");
  assert.equal(header.id, sessionId);
  assert.equal(header.cwd, resolve(dir));
  assert.equal(header.parentSession, parentSession);
  // A second call never reuses an id or overwrites the first file.
  const second = createChildSessionFile({ cwd: dir, sessionDir: dir, parentSession });
  assert.notEqual(second.sessionId, sessionId);
  assert.equal(JSON.parse(firstLine(sessionFile)).id, sessionId);
}));

test("child session startup keeps any valid header, rejects a header-less file, and rebinds a missing one", () => withTmpDir((dir) => {
  const created = createChildSessionFile({ cwd: dir, sessionDir: dir, parentSession: join(dir, "root.jsonl") });
  ensureChildSessionFile({ sessionFile: created.sessionFile, sessionId: created.sessionId, cwd: dir, parentSession: join(dir, "root.jsonl") });

  // A session written by an earlier version carries the Pi id from spawn time, not the agent id.
  // The recorded path is authoritative, so a mismatch must not block the resume.
  const legacy = join(dir, "legacy.jsonl");
  writeFileSync(legacy, `${JSON.stringify({ type: "session", version: 3, id: "legacy-pi-session-id", timestamp: "t", cwd: dir })}\n`);
  ensureChildSessionFile({ sessionFile: legacy, sessionId: "agent_legacy_child", cwd: dir });

  // Append-recreated after a delete: no header, must not resume silently.
  const broken = join(dir, "broken.jsonl");
  writeFileSync(broken, `${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "t", message: { role: "user", content: [] } })}\n`);
  assert.throws(() => ensureChildSessionFile({ sessionFile: broken, sessionId: "session-under-test", cwd: dir }), /PI_SUBAGENT_CHILD_SESSION_INVALID/);

  // A deleted file is rebuilt at the recorded path with the recorded id.
  rmSync(created.sessionFile, { force: true });
  ensureChildSessionFile({ sessionFile: created.sessionFile, sessionId: created.sessionId, cwd: dir, parentSession: join(dir, "root.jsonl") });
  assert.equal(JSON.parse(firstLine(created.sessionFile)).id, created.sessionId);
}));

test("root agent id follows a restored registry root, including old prefixed records", () => {
  const legacy = new AgentManager(new FakeNativeStatePort({ rootSessionId: "session-1" }), { create: () => { throw new Error("unused"); } });
  legacy.registerRoot({ agentId: "root_session-1", name: "Root", childSessionFile: "/tmp/root.jsonl", cwd: "/tmp" });
  assert.equal(resolveRootAgentId(legacy, "session-1"), "root_session-1");

  const fresh = new AgentManager(new FakeNativeStatePort({ rootSessionId: "session-2" }), { create: () => { throw new Error("unused"); } });
  assert.equal(resolveRootAgentId(fresh, "session-2"), "session-2");
});

/** A child session opened directly has no child env and no registry; owning it would double-write the file. */
test("a session whose header has parentSession is not taken over as a new tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-guard-"));
  const path = join(dir, "child.jsonl");
  try {
    const sessionId = "child-session-id";
    const port = new FakeNativeStatePort({ rootSessionId: sessionId });
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<unknown> }>();
    let appends = 0;
    let notified = 0;
    const statuses: Array<string | undefined> = [];
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<unknown> }) { tools.set(tool.name, tool); },
      appendEntry() { appends++; },
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: dir,
      mode: "rpc",
      ui: { notify() { notified++; }, setStatus(key: string, text: string | undefined) { assert.equal(key, "pi-subagent"); statuses.push(text); } },
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => path,
        getEntries: () => port.readEntries(),
        getHeader: () => ({ type: "session", id: sessionId, timestamp: "t", cwd: dir, parentSession: join(dir, "root.jsonl") }),
      },
    } as unknown as ExtensionContext;

    // No owner lock, no bridge, no registry write, and every tool stays unavailable.
    await handlers.get("session_start")!({ reason: "startup" }, ctx);
    assert.equal(notified, 1);
    assert.deepEqual(statuses, [undefined], "an unavailable registry must clear stale RPC status");
    assert.equal(appends, 0);
    assert.equal(existsSync(`${path}.pi-subagent-owner`), false);
    assert.equal(existsSync(join(tmpdir(), "pi-subagent", `${sessionId}.sock`)), false);
    for (const name of ["agent_create", "agent_send", "agent_list", "agent_status"]) {
      await assert.rejects(tools.get(name)!.execute("guard-test", { agentId: sessionId }), /PI_SUBAGENT_SESSION_NOT_STARTED: PI_SUBAGENT_CHILD_SESSION_OPENED/);
    }
    await handlers.get("session_shutdown")!({}, ctx);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Idle child: start never models, it only reports the native session it owns. */
class IdleRuntime implements AgentRuntime {
  private readonly listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  async start(agent: AgentRecord): Promise<RuntimeObservation> { return { sessionFile: agent.childSessionFile, observedAt: "t" }; }
  async send() { return { delivered: true }; }
  async abort() { return { accepted: true, observedAt: "t" }; }
  async close() { return { exited: true, observedAt: "t" }; }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
}

test("agent_create gives the child Pi's session id and links its header to the parent session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-create-child-"));
  const childCwd = join(dir, "work");
  const rootSessionFile = join(dir, "root.jsonl");
  try {
    const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
    const manager = new AgentManager(port, { create: () => new IdleRuntime() });
    manager.registerRoot({ agentId: "root-session", name: "Root", cwd: dir, childSessionFile: rootSessionFile });
    const ctx = { cwd: dir, sessionManager: {
      getSessionDir: () => dir,
      getSessionId: () => "root-session",
      getSessionFile: () => rootSessionFile,
      getEntries: () => port.readEntries(),
      getHeader: () => null,
    } } as unknown as ExtensionContext;

    const { agent } = await createChild(manager, ctx, "root-session", { name: "Review", cwd: childCwd });
    // The receipt is a compact view; session linkage is verified on the record.
    const record = manager.state.getAgent(agent.agentId)!;
    const header = JSON.parse(firstLine(record.childSessionFile)) as Record<string, unknown>;
    assert.equal(header.type, "session");
    assert.equal(header.id, agent.agentId);
    assert.equal(header.parentSession, rootSessionFile);
    assert.equal(header.cwd, resolve(childCwd));
    assert.equal(basename(record.childSessionFile).endsWith(`_${agent.agentId}.jsonl`), true);

    // A nested child links to its direct parent's session, not the root session.
    const nested = await createChild(manager, ctx, agent.agentId, { name: "Sub review", cwd: childCwd });
    assert.equal((JSON.parse(firstLine(manager.state.getAgent(nested.agent.agentId)!.childSessionFile)) as Record<string, unknown>).parentSession, record.childSessionFile);

    // An omitted cwd inherits the creating agent's own working directory.
    const inherited = await createChild(manager, ctx, agent.agentId, { name: "Inherit" });
    assert.equal(manager.state.getAgent(inherited.agent.agentId)?.cwd, resolve(childCwd));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** An inherited thinking level only travels with the model it was chosen for. */
test("agent_create inherits thinking only when the child runs the caller's model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-create-thinking-"));
  const rootSessionFile = join(dir, "root.jsonl");
  try {
    const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
    const manager = new AgentManager(port, { create: () => new IdleRuntime() });
    manager.registerRoot({ agentId: "root-session", name: "Root", cwd: dir, childSessionFile: rootSessionFile, model: { provider: "anthropic", id: "claude-a" }, thinkingLevel: "xhigh" });
    const ctx = { cwd: dir, sessionManager: {
      getSessionDir: () => dir,
      getSessionId: () => "root-session",
      getSessionFile: () => rootSessionFile,
      getEntries: () => port.readEntries(),
      getHeader: () => null,
    } } as unknown as ExtensionContext;

    // Same model as the caller: thinking inherits.
    const same = await createChild(manager, ctx, "root-session", { name: "Same" });
    assert.equal(manager.state.getAgent(same.agent.agentId)?.thinkingLevel, "xhigh");
    assert.equal(manager.state.getAgent(same.agent.agentId)?.model?.id, "claude-a");

    // A different explicit model: the caller's thinking level is a preference for
    // the caller's model, so the child falls back to Pi's default (no --thinking).
    const other = await createChild(manager, ctx, "root-session", { name: "Other", model: { provider: "openai", id: "gpt-x" } });
    assert.equal(manager.state.getAgent(other.agent.agentId)?.thinkingLevel, undefined);
    assert.equal(manager.state.getAgent(other.agent.agentId)?.model?.id, "gpt-x");

    // An explicit thinking level always applies, whatever the model.
    const explicit = await createChild(manager, ctx, "root-session", { name: "Explicit", model: { provider: "openai", id: "gpt-y" }, thinkingLevel: "low" });
    assert.equal(manager.state.getAgent(explicit.agent.agentId)?.thinkingLevel, "low");

    // modelFallback wins over the parent record and carries its own thinking.
    const viaFallback = await createChild(manager, ctx, "root-session", { name: "Fallback" }, undefined, undefined, { provider: "openai", id: "gpt-z" }, "medium");
    const fallbackRecord = manager.state.getAgent(viaFallback.agent.agentId)!;
    assert.equal(fallbackRecord.model?.id, "gpt-z");
    assert.equal(fallbackRecord.thinkingLevel, "medium");

    // Forced-schema omission reaches the same inheritance path, not an explicit override.
    for (const thinking of ["", null, "high", "off"]) {
      const cleaned = normalizeAgentArgs("agent_create", { name: "Forced thinking", thinking });
      const result = await createChild(manager, ctx, "root-session", {
        name: cleaned.name as string,
        ...(cleaned.thinking === undefined ? {} : { thinkingLevel: cleaned.thinking as string }),
      }, undefined, undefined, { provider: "fixture", id: "model" }, "medium");
      assert.equal(manager.state.getAgent(result.agent.agentId)?.thinkingLevel, thinking === "" || thinking === null ? "medium" : thinking);
    }

    // A live ctx thinking pairs with the live ctx model: with thinkingFallback set
    // and no modelFallback, the caller's live model is unknown, so a stale parent
    // record must not validate the level.
    const noModel = await createChild(manager, ctx, "root-session", { name: "No model" }, undefined, undefined, undefined, "high");
    const noModelRecord = manager.state.getAgent(noModel.agent.agentId)!;
    assert.equal(noModelRecord.model?.id, "claude-a"); // model still falls back to the parent record
    assert.equal(noModelRecord.thinkingLevel, undefined); // ...but the level cannot be verified against it

    // Bridge-style child path (no fallbacks): a parent record on a different model
    // still contributes its persisted pair when the child inherits that model.
    const childPath = await createChild(manager, ctx, other.agent.agentId, { name: "Child path" });
    const childPathRecord = manager.state.getAgent(childPath.agent.agentId)!;
    assert.equal(childPathRecord.model?.id, "gpt-x");
    assert.equal(childPathRecord.thinkingLevel, undefined);

    // model fully unresolved (no source anywhere): no --model/--thinking flags,
    // the spawned process runs Pi's own default model and thinking.
    const portBare = new FakeNativeStatePort({ rootSessionId: "bare" });
    const bareManager = new AgentManager(portBare, { create: () => new IdleRuntime() });
    bareManager.registerRoot({ agentId: "bare", name: "Bare", cwd: dir, childSessionFile: rootSessionFile });
    const bare = await createChild(bareManager, ctx, "bare", { name: "Bare child" }, undefined, undefined, undefined, "high");
    const bareRecord = bareManager.state.getAgent(bare.agent.agentId)!;
    assert.equal(bareRecord.model, undefined);
    assert.equal(bareRecord.thinkingLevel, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** When a second process loses the owner race, the tool error names the underlying cause. */
test("a session that loses the owner race reports the conflict inside SESSION_NOT_STARTED", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-conflict-"));
  const path = join(dir, "root.jsonl");
  try {
    const sessionId = "conflict-session";
    // A marker naming this live process makes acquire judge it non-stale and fail.
    const { getProcessIdentity } = await import("../src/lifecycle/process-identity.ts");
    writeFileSync(`${path}.pi-subagent-owner`, JSON.stringify({ pid: process.pid, rootSessionId: sessionId, connectionId: "another-owner", pidIdentity: getProcessIdentity(process.pid) }));
    const port = new FakeNativeStatePort({ rootSessionId: sessionId });
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<unknown> }>();
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<unknown> }) { tools.set(tool.name, tool); },
      appendEntry() {},
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: dir,
      mode: "rpc",
      ui: { notify() {} },
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => path,
        getEntries: () => port.readEntries(),
        getHeader: () => ({ type: "session", id: sessionId, timestamp: "t", cwd: dir }),
      },
    } as unknown as ExtensionContext;
    await assert.rejects(handlers.get("session_start")!({ reason: "startup" }, ctx), /ROOT_OWNER_CONFLICT/);
    await assert.rejects(
      tools.get("agent_send")!.execute("conflict-test", { agentId: sessionId, text: "hi" }),
      /PI_SUBAGENT_SESSION_NOT_STARTED: ROOT_OWNER_CONFLICT/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
