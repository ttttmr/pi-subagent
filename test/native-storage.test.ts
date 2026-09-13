import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { SessionManagerStatePort } from "../src/native/state-store.ts";
import { StateCore } from "../src/core/state.ts";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

test("native-new-session-storage observes the assistant gate with synthetic fixture messages",  async () => {
  const { SessionManager } = await import(PI_PACKAGE);
  const dir = await mkdtemp(join("/tmp", "pi-subagent-native-"));
  try {
    const session = SessionManager.create("/tmp/pi-subagent-test", dir);
    const path = session.getSessionFile();
    assert.ok(path);
    session.appendCustomEntry("pi-subagent.test-buffer-probe", { before: true });
    assert.equal(existsSync(path), false);
    assert.equal(new SessionManagerStatePort(session).persistenceStatus().ready, false);

    session.appendMessage({ role: "user", content: "native gate", timestamp: Date.now() });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "settled" }],
      api: "openai-responses",
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    assert.equal(existsSync(path), true);
    assert.equal(new SessionManagerStatePort(session).persistenceStatus().ready, true);

    const port = new SessionManagerStatePort(session);
    const core = new StateCore(port);
    const root = core.registerRoot({ name: "Root", agentId: "root", childSessionFile: path, cwd: "/tmp/pi-subagent-test" });
    assert.equal(root.agentId, "root");
    const reopened = SessionManager.open(path);
    assert.ok(reopened.getEntries().some((entry: { type?: string; customType?: string }) => entry.type === "custom" && entry.customType === "pi-subagent.state.v1"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("native fork retains custom history while active navigation remains separate", async () => {
  const { SessionManager } = await import(PI_PACKAGE);
  const dir = await mkdtemp(join("/tmp", "pi-subagent-fork-"));
  try {
    const session = SessionManager.create("/tmp/pi-subagent-fork", dir);
    session.appendMessage({ role: "user", content: "history", timestamp: Date.now() });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "history-ok" }],
      api: "openai-responses",
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: Date.now(),
    });
    const stateId = session.appendCustomEntry("pi-subagent.state.v1", { agentId: "a" });
    const forkPath = session.createBranchedSession(stateId);
    assert.ok(forkPath);
    const fork = SessionManager.open(forkPath);
    assert.ok(fork.getEntries().some((entry: { id?: string }) => entry.id === stateId));
    assert.ok(session.getEntries().some((entry: { id?: string }) => entry.id === stateId));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
