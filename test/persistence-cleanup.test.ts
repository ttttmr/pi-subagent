import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import type { AgentRuntime, RuntimeLifecycleEvent } from "../src/core/types.ts";

async function setup() {
  const port = new FakeNativeStatePort({ rootSessionId: "root" });
  const closed: string[] = [];
  const listeners = new Map<string, (event: RuntimeLifecycleEvent) => void>();
  const manager = new AgentManager(port, { create(agent): AgentRuntime {
    return {
      async start() { return { observedAt: new Date().toISOString() }; },
      async send() { return { delivered: true }; },
      async abort() { return { accepted: true, observedAt: new Date().toISOString() }; },
      async close() { closed.push(agent.agentId); return { exited: true, observedAt: new Date().toISOString() }; },
      onLifecycleEvent(listener) { listeners.set(agent.agentId, listener); return () => {}; },
    };
  } });
  manager.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  for (const [agentId, parentAgentId] of [["a", "r"], ["b", "r"], ["c", "a"]]) {
    await manager.create({ name: agentId!, agentId, parentAgentId, cwd: "/tmp", childSessionFile: `${agentId}.jsonl` });
  }
  return { manager, port, closed, listeners };
}

test("shutdown attempts every owned descendant even when native persistence fails", async () => {
  const { manager, port, closed } = await setup();
  port.setPersistenceReady(false);
  await assert.rejects(manager.suspend("r"), /SUBTREE_CLEANUP_INCOMPLETE/);
  assert.deepEqual(closed.sort(), ["a", "b", "c"]);
  assert.throws(() => manager.assertHealthy(), /LIFECYCLE_PERSISTENCE_FAILED/);
  port.setPersistenceReady(true);
  await assert.rejects(manager.create({ name: "new", agentId: "new", parentAgentId: "r", cwd: "/tmp", childSessionFile: "new.jsonl" }), /LIFECYCLE_PERSISTENCE_FAILED/);
  assert.equal(manager.state.getAgent("new"), undefined);
});

test("explicit close attempts the complete subtree even when beginClose cannot persist", async () => {
  const { manager, port, closed } = await setup();
  port.setPersistenceReady(false);
  await assert.rejects(manager.close("a"), /CLOSE_PERSISTENCE_FAILED/);
  assert.deepEqual(closed, ["c", "a"]);
  assert.throws(() => manager.assertHealthy(), /LIFECYCLE_PERSISTENCE_FAILED/);
});

test("exit callback cannot throw or skip descendants on a failed native append", async () => {
  const { manager, port, closed, listeners } = await setup();
  port.setPersistenceReady(false);
  assert.doesNotThrow(() => listeners.get("a")!({ type: "exit", reason: "normal", observation: { observedAt: new Date().toISOString() } }));
  // Joining the same subtree stop also consumes its explicit cleanup error.
  await assert.rejects(manager.suspend("c"), /SUBTREE_CLEANUP_INCOMPLETE/);
  assert.deepEqual(closed, ["c"]);
  assert.throws(() => manager.assertHealthy(), /LIFECYCLE_PERSISTENCE_FAILED/);
});
