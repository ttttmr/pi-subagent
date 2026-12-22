import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { AGENT_FORK_MESSAGE_TYPE, CHILD_MARKER_CUSTOM_TYPE, childMarkerEntry, childSystemPromptFile, createChildSessionFile, ensureChildSessionFile, hasOwnChildMarker, isSubagentChildSession } from "../src/native/child-session.ts";
import { STATE_CUSTOM_TYPE } from "../src/native/state-store.ts";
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
  const lines = readFileSync(sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2);
  assert.equal(lines[1]!.type, "custom");
  assert.equal(lines[1]!.customType, CHILD_MARKER_CUSTOM_TYPE);
  assert.deepEqual(lines[1]!.data, { version: 1, kind: "pi-subagent-child", agentId: sessionId });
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

  // A deleted file is rebuilt at the recorded path with the recorded id and child marker.
  rmSync(created.sessionFile, { force: true });
  ensureChildSessionFile({ sessionFile: created.sessionFile, sessionId: created.sessionId, cwd: dir, parentSession: join(dir, "root.jsonl") });
  const rebuilt = readFileSync(created.sessionFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rebuilt[0]!.id, created.sessionId);
  assert.equal(rebuilt[1]!.customType, CHILD_MARKER_CUSTOM_TYPE);
  assert.deepEqual(rebuilt[1]!.data, { version: 1, kind: "pi-subagent-child", agentId: created.sessionId });
}));

test("root agent id follows a restored registry root, including old prefixed records", () => {
  const legacy = new AgentManager(new FakeNativeStatePort({ rootSessionId: "session-1" }), { create: () => { throw new Error("unused"); } });
  legacy.registerRoot({ agentId: "root_session-1", name: "Root", childSessionFile: "/tmp/root.jsonl", cwd: "/tmp" });
  assert.equal(resolveRootAgentId(legacy, "session-1"), "root_session-1");

  const fresh = new AgentManager(new FakeNativeStatePort({ rootSessionId: "session-2" }), { create: () => { throw new Error("unused"); } });
  assert.equal(resolveRootAgentId(fresh, "session-2"), "session-2");
});

/** A child session opened directly has no child env and no registry; owning it would double-write the file. */
test("a subagent child session opened directly is not taken over as a new tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-guard-"));
  const path = join(dir, "child.jsonl");
  try {
    const sessionId = "child-session-id";
    const rootStateEntry = {
      type: "custom",
      customType: STATE_CUSTOM_TYPE,
      data: {
        version: 2,
        kind: "pi-subagent-state",
        rootSessionId: "original-root",
        sequence: 1,
        recordType: "agent",
        data: { agentId: "original-root", name: "Root", parentAgentId: null, rootSessionId: "original-root", childSessionFile: join(dir, "root.jsonl"), cwd: dir, state: "open", activity: "idle", createdAt: "t", updatedAt: "t" },
      },
    };
    const variants = [
      { label: "fresh child marker", entries: [childMarkerEntry(sessionId)] },
      { label: "forked child from root with state", entries: [rootStateEntry, { type: "custom_message", customType: AGENT_FORK_MESSAGE_TYPE, details: { agentId: sessionId, parentAgentId: "parent" } }] },
    ];
    for (const variant of variants) {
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
          getEntries: () => variant.entries,
          getHeader: () => ({ type: "session", id: sessionId, timestamp: "t", cwd: dir, parentSession: join(dir, "root.jsonl") }),
        },
      } as unknown as ExtensionContext;

      // No owner lock, no bridge, no registry write, and every tool stays unavailable.
      await handlers.get("session_start")!({ reason: "startup" }, ctx);
      assert.equal(notified, 1, variant.label);
      assert.deepEqual(statuses, [undefined], `${variant.label}: an unavailable registry must clear stale RPC status`);
      assert.equal(appends, 0, variant.label);
      assert.equal(existsSync(`${path}.pi-subagent-owner`), false, variant.label);
      assert.equal(existsSync(join(tmpdir(), "pi-subagent", `${sessionId}.sock`)), false, variant.label);
      for (const name of ["agent_create", "agent_send", "agent_list", "agent_status", "agent_profiles"]) {
        await assert.rejects(tools.get(name)!.execute("guard-test", { agentId: sessionId }), /PI_SUBAGENT_SESSION_NOT_STARTED: PI_SUBAGENT_CHILD_SESSION_OPENED/, `${variant.label}: ${name}`);
      }
      await handlers.get("session_shutdown")!({}, ctx);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ordinary forks and worktree handoffs with parentSession start as writable roots, while legacy child sessions stay blocked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-handoff-"));
  try {
    const parentFile = join(dir, "origin-root.jsonl");
    const legacyDirectFile = join(dir, "legacy-child.jsonl");
    const legacyGrandchildFile = join(dir, "legacy-grandchild.jsonl");
    const legacyPromptOnlyFile = join(dir, "legacy-prompt-only.jsonl");
    const legacyNoParentFile = join(dir, "legacy-no-parent.jsonl");

    const registryEntries = [
      { type: "session", version: 3, id: "origin-root", timestamp: "t", cwd: dir },
      {
        type: "custom", id: "e1", parentId: null, timestamp: "t", customType: STATE_CUSTOM_TYPE,
        data: {
          version: 2, kind: "pi-subagent-state", rootSessionId: "origin-root", sequence: 1, recordType: "agent",
          data: { agentId: "origin-root", name: "Root", parentAgentId: null, rootSessionId: "origin-root", childSessionFile: parentFile, cwd: dir, state: "open", activity: "idle", createdAt: "t", updatedAt: "t" },
        },
      },
      {
        type: "custom", id: "e2", parentId: "e1", timestamp: "t", customType: STATE_CUSTOM_TYPE,
        data: {
          version: 2, kind: "pi-subagent-state", rootSessionId: "origin-root", sequence: 2, recordType: "agent",
          data: { agentId: "legacy-child-id", name: "Child", parentAgentId: "origin-root", rootSessionId: "origin-root", childSessionFile: legacyDirectFile, cwd: dir, state: "stopped", activity: "idle", createdAt: "t", updatedAt: "t" },
        },
      },
      {
        type: "custom", id: "e3", parentId: "e2", timestamp: "t", customType: STATE_CUSTOM_TYPE,
        data: {
          version: 2, kind: "pi-subagent-state", rootSessionId: "origin-root", sequence: 3, recordType: "agent",
          data: { agentId: "agent_legacy_grandchild", name: "Grandchild", parentAgentId: "legacy-child-id", rootSessionId: "origin-root", childSessionFile: legacyGrandchildFile, cwd: dir, state: "stopped", activity: "idle", createdAt: "t", updatedAt: "t" },
        },
      },
    ];
    writeFileSync(parentFile, `${registryEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    writeFileSync(legacyDirectFile, `${JSON.stringify({ type: "session", version: 3, id: "legacy-child-id", timestamp: "t", cwd: dir, parentSession: parentFile })}\n`);
    writeFileSync(legacyGrandchildFile, `${JSON.stringify({ type: "session", version: 3, id: "legacy-pi-id", timestamp: "t", cwd: dir, parentSession: legacyDirectFile })}\n`);
    writeFileSync(legacyPromptOnlyFile, `${JSON.stringify({ type: "session", version: 3, id: "prompt-only", timestamp: "t", cwd: dir, parentSession: join(dir, "deleted-root.jsonl") })}\n`);
    writeFileSync(childSystemPromptFile(legacyPromptOnlyFile), "prompt\n");
    writeFileSync(legacyNoParentFile, `${JSON.stringify({ type: "session", version: 3, id: "legacy-no-parent", timestamp: "t", cwd: dir })}\n`);
    writeFileSync(childSystemPromptFile(legacyNoParentFile), "prompt\n");

    // Legacy child detection: direct registry match, multi-hop grandchild path match, and companion .system.md (with or without parentSession).
    assert.equal(await isSubagentChildSession({ sessionId: "legacy-child-id", entries: [], parentSession: parentFile, getSessionFile: () => legacyDirectFile }), true);
    assert.equal(await isSubagentChildSession({ sessionId: "legacy-pi-id", entries: [], parentSession: legacyDirectFile, getSessionFile: () => legacyGrandchildFile }), true);
    assert.equal(await isSubagentChildSession({ sessionId: "prompt-only", entries: [], parentSession: join(dir, "deleted-root.jsonl"), getSessionFile: () => legacyPromptOnlyFile }), true);
    assert.equal(await isSubagentChildSession({ sessionId: "legacy-no-parent", entries: [], parentSession: undefined, getSessionFile: () => legacyNoParentFile }), true);

    // End-to-end session_start guard for legacy children: no-parentSession+.system.md and ancestor-registered without .system.md.
    for (const legacyCase of [
      { label: "legacy no-parent .system.md", sessionId: "legacy-no-parent", sessionFile: legacyNoParentFile, parentSession: undefined },
      { label: "legacy ancestor registry", sessionId: "legacy-child-id", sessionFile: legacyDirectFile, parentSession: parentFile },
    ]) {
      const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
      const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<unknown> }>();
      let notified = 0;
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
        ui: { notify() { notified++; }, setStatus() {}, setWidget() {} },
        sessionManager: {
          getSessionId: () => legacyCase.sessionId,
          getSessionFile: () => legacyCase.sessionFile,
          getSessionDir: () => dir,
          getEntries: () => [],
          getHeader: () => ({ type: "session", id: legacyCase.sessionId, timestamp: "t", cwd: dir, ...(legacyCase.parentSession ? { parentSession: legacyCase.parentSession } : {}) }),
        },
      } as unknown as ExtensionContext;
      await handlers.get("session_start")!({ reason: "startup" }, ctx);
      try {
        assert.equal(notified, 1, legacyCase.label);
        assert.equal(existsSync(`${legacyCase.sessionFile}.pi-subagent-owner`), false, legacyCase.label);
        await assert.rejects(tools.get("agent_list")!.execute("legacy-guard", {}), /PI_SUBAGENT_SESSION_NOT_STARTED: PI_SUBAGENT_CHILD_SESSION_OPENED/, legacyCase.label);
      } finally {
        await handlers.get("session_shutdown")!({}, ctx);
      }
    }

    // Pi /fork of a child session gets a new sessionId & file path without .system.md -> not the live child.
    assert.equal(await isSubagentChildSession({
      sessionId: "forked-from-child",
      entries: [childMarkerEntry("legacy-child-id"), { type: "custom_message", customType: AGENT_FORK_MESSAGE_TYPE, details: { agentId: "legacy-child-id" } }],
      parentSession: legacyDirectFile,
      getSessionFile: () => join(dir, "forked-from-child.jsonl"),
    }), false);

    // Ordinary worktree handoff / empty /fork (parentSession set, no copied state, not a registered child) starts as a writable root.
    for (const reason of ["startup", "fork"] as const) {
      const sessionId = `ho-${reason}-${Math.random().toString(36).slice(2, 8)}`;
      const sessionPath = join(dir, `${sessionId}.jsonl`);
      writeFileSync(sessionPath, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t", cwd: dir, parentSession: parentFile })}\n`);
      const port = new FakeNativeStatePort({ rootSessionId: sessionId });
      const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
      const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }>();
      let notified = 0;
      rootExtension({
        registerCommand() {},
        registerMessageRenderer() {},
        getSessionName: () => "Worktree Handoff",
        on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
        registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }) { tools.set(tool.name, tool); },
        appendEntry(customType: string, data: unknown) {
          if (customType === STATE_CUSTOM_TYPE) {
            const envelope = data as { recordType: never; data: unknown; sequence: number };
            port.append(envelope.recordType, envelope.data, envelope.sequence);
          }
        },
      } as unknown as ExtensionAPI);
      const ctx = {
        cwd: dir,
        mode: "rpc",
        ui: { notify() { notified++; }, setStatus() {}, setWidget() {} },
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => sessionPath,
          getSessionDir: () => dir,
          getEntries: () => port.readEntries(),
          getHeader: () => ({ type: "session", id: sessionId, timestamp: "t", cwd: dir, parentSession: parentFile }),
        },
      } as unknown as ExtensionContext;

      await handlers.get("session_start")!({ reason }, ctx);
      try {
        assert.equal(notified, 0, reason);
        assert.equal(existsSync(`${sessionPath}.pi-subagent-owner`), true, reason);
        const profiles = await tools.get("agent_profiles")!.execute("profiles", {});
        assert.equal(Array.isArray((profiles.details as { profiles: unknown[] }).profiles), true, reason);
        const listed = await tools.get("agent_list")!.execute("list", {});
        assert.deepEqual((listed.details as { agents: unknown[] }).agents, []);
      } finally {
        await handlers.get("session_shutdown")!({}, ctx);
      }
    }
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

test("ancestor scan handles cycles, corrupt/missing ancestors, depth limits, symlinks, non-ENOENT errors, and own-root short-circuit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-ancestor-edge-"));
  try {
    // 1. Cycle: a -> b -> a terminates cleanly.
    const cycleA = join(dir, "cycle-a.jsonl");
    const cycleB = join(dir, "cycle-b.jsonl");
    writeFileSync(cycleA, `${JSON.stringify({ type: "session", version: 3, id: "a", timestamp: "t", cwd: dir, parentSession: cycleB })}\n`);
    writeFileSync(cycleB, `${JSON.stringify({ type: "session", version: 3, id: "b", timestamp: "t", cwd: dir, parentSession: cycleA })}\n`);
    assert.equal(await isSubagentChildSession({ sessionId: "cycle-leaf", entries: [], parentSession: cycleA }), false);

    // 2. Corrupt / non-session ancestor fails open without throwing.
    const corrupt = join(dir, "corrupt.jsonl");
    writeFileSync(corrupt, "{not json\n");
    assert.equal(await isSubagentChildSession({ sessionId: "corrupt-leaf", entries: [], parentSession: corrupt }), false);

    // 3. Missing ancestor (ENOENT) fails open without reporting a read error.
    const enoentErrors: string[] = [];
    assert.equal(await isSubagentChildSession({
      sessionId: "missing-leaf",
      entries: [],
      parentSession: join(dir, "absent.jsonl"),
      onAncestorReadError: (p) => enoentErrors.push(p),
    }), false);
    assert.deepEqual(enoentErrors, []);

    // 4. Non-ENOENT read error (directory path -> EISDIR) reports via onAncestorReadError and fails open.
    const unreadableDir = join(dir, "not-a-file");
    mkdirSync(unreadableDir);
    const readErrors: string[] = [];
    assert.equal(await isSubagentChildSession({
      sessionId: "dir-leaf",
      entries: [],
      parentSession: unreadableDir,
      onAncestorReadError: (p) => readErrors.push(p),
    }), false);
    assert.deepEqual(readErrors, [unreadableDir]);

    // 5. Own root registry short-circuits ancestor scanning before touching parentSession.
    const shortCircuitErrors: string[] = [];
    assert.equal(await isSubagentChildSession({
      sessionId: "own-root",
      entries: [{
        type: "custom",
        customType: STATE_CUSTOM_TYPE,
        data: { version: 2, kind: "pi-subagent-state", rootSessionId: "own-root", sequence: 1, recordType: "agent", data: {} },
      }],
      parentSession: unreadableDir,
      onAncestorReadError: (p) => shortCircuitErrors.push(p),
    }), false);
    assert.deepEqual(shortCircuitErrors, []);

    // 6. Depth limit: child registered 9 hops away exceeds MAX_ANCESTOR_DEPTH (8) and terminates cleanly.
    const deepRoot = join(dir, "deep-0.jsonl");
    const deepLeaf = join(dir, "deep-leaf.jsonl");
    writeFileSync(deepRoot, [
      JSON.stringify({ type: "session", version: 3, id: "deep-0", timestamp: "t", cwd: dir }),
      JSON.stringify({
        type: "custom", id: "e1", parentId: null, timestamp: "t", customType: STATE_CUSTOM_TYPE,
        data: {
          version: 2, kind: "pi-subagent-state", rootSessionId: "deep-0", sequence: 1, recordType: "agent",
          data: { agentId: "deep-leaf-id", name: "Deep", parentAgentId: "deep-0", rootSessionId: "deep-0", childSessionFile: deepLeaf, cwd: dir, state: "stopped", activity: "idle", createdAt: "t", updatedAt: "t" },
        },
      }),
    ].join("\n") + "\n");
    let prev = deepRoot;
    for (let i = 1; i <= 8; i++) {
      const hop = join(dir, `deep-${i}.jsonl`);
      writeFileSync(hop, `${JSON.stringify({ type: "session", version: 3, id: `deep-${i}`, timestamp: "t", cwd: dir, parentSession: prev })}\n`);
      prev = hop;
    }
    assert.equal(await isSubagentChildSession({ sessionId: "deep-leaf-id", entries: [], parentSession: prev, getSessionFile: () => deepLeaf }), false);

    // 7. Symlinked session path resolves to canonical childSessionFile in ancestor registry.
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    mkdirSync(realDir);
    symlinkSync(realDir, linkDir);
    const realChild = join(realDir, "sym-child.jsonl");
    const linkChild = join(linkDir, "sym-child.jsonl");
    const symRoot = join(realDir, "sym-root.jsonl");
    writeFileSync(realChild, `${JSON.stringify({ type: "session", version: 3, id: "different-pi-id", timestamp: "t", cwd: realDir, parentSession: symRoot })}\n`);
    writeFileSync(symRoot, [
      JSON.stringify({ type: "session", version: 3, id: "sym-root", timestamp: "t", cwd: realDir }),
      JSON.stringify({
        type: "custom", id: "e1", parentId: null, timestamp: "t", customType: STATE_CUSTOM_TYPE,
        data: {
          version: 2, kind: "pi-subagent-state", rootSessionId: "sym-root", sequence: 1, recordType: "agent",
          data: { agentId: "agent_sym", name: "Sym", parentAgentId: "sym-root", rootSessionId: "sym-root", childSessionFile: realChild, cwd: realDir, state: "stopped", activity: "idle", createdAt: "t", updatedAt: "t" },
        },
      }),
    ].join("\n") + "\n");
    assert.equal(await isSubagentChildSession({ sessionId: "different-pi-id", entries: [], parentSession: symRoot, getSessionFile: () => linkChild }), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SessionManager.open round-trips the child marker cleanly and forkFrom produces a non-child session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-sm-roundtrip-"));
  try {
    const parentFile = join(dir, "root.jsonl");
    writeFileSync(parentFile, `${JSON.stringify({ type: "session", version: 3, id: "root-id", timestamp: new Date().toISOString(), cwd: dir })}\n`);
    const created = createChildSessionFile({ cwd: dir, sessionDir: dir, parentSession: parentFile });
    const opened = SessionManager.open(created.sessionFile, dir);
    assert.equal(opened.getSessionId(), created.sessionId);
    assert.equal(hasOwnChildMarker(opened.getEntries() as unknown as Parameters<typeof hasOwnChildMarker>[0], opened.getSessionId()), true);
    opened.appendMessage({ role: "user", content: [{ type: "text", text: "hello child" }], timestamp: Date.now() });
    const reopened = SessionManager.open(created.sessionFile, dir);
    assert.equal(hasOwnChildMarker(reopened.getEntries() as unknown as Parameters<typeof hasOwnChildMarker>[0], reopened.getSessionId()), true);
    assert.equal(reopened.getEntries().length, 2);

    const forked = SessionManager.forkFrom(created.sessionFile, dir, dir);
    assert.notEqual(forked.getSessionId(), created.sessionId);
    assert.equal(await isSubagentChildSession({
      sessionId: forked.getSessionId(),
      entries: forked.getEntries() as unknown as Parameters<typeof hasOwnChildMarker>[0],
      parentSession: forked.getHeader()?.parentSession,
      getSessionFile: () => forked.getSessionFile(),
    }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("session_shutdown during async child check prevents orphaned owner lock and bridge socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-shutdown-race-"));
  try {
    const parentFile = join(dir, "big-parent.jsonl");
    const sessionId = `race-${Math.random().toString(36).slice(2, 8)}`;
    const sessionFile = join(dir, `${sessionId}.jsonl`);
    // Multi-line parent file ensures isSubagentChildSession yields across I/O ticks.
    const pad = "x".repeat(4096);
    const lines = [JSON.stringify({ type: "session", version: 3, id: "big-parent", timestamp: "t", cwd: dir })];
    for (let i = 0; i < 64; i++) lines.push(JSON.stringify({ type: "custom", id: `p${i}`, parentId: null, timestamp: "t", customType: "pad", data: pad }));
    writeFileSync(parentFile, `${lines.join("\n")}\n`);
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "t", cwd: dir, parentSession: parentFile })}\n`);

    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool() {},
      appendEntry() {},
    } as unknown as ExtensionAPI);
    const ctx = {
      cwd: dir,
      mode: "rpc",
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => sessionFile,
        getSessionDir: () => dir,
        getEntries: () => [],
        getHeader: () => ({ type: "session", id: sessionId, timestamp: "t", cwd: dir, parentSession: parentFile }),
      },
    } as unknown as ExtensionContext;

    const starting = handlers.get("session_start")!({ reason: "startup" }, ctx);
    await handlers.get("session_shutdown")!({}, ctx);
    await starting;
    assert.equal(existsSync(`${sessionFile}.pi-subagent-owner`), false);
    assert.equal(existsSync(join(tmpdir(), "pi-subagent", `${sessionId}.sock`)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
