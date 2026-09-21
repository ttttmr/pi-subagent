import assert from "node:assert/strict";
import { test } from "node:test";
import { StateCore } from "../src/core/state.ts";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { getRecordedRootSessionId } from "../src/native/state-store.ts";

function fixture() {
  const port = new FakeNativeStatePort({ rootSessionId: "root" });
  const state = new StateCore(port);
  state.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  state.createAgent({ name: "a", agentId: "a", parentAgentId: "r", cwd: "/tmp", childSessionFile: "a.jsonl" });
  return { port, state };
}

test("invalid native authority cannot silently become a new tree", () => {
  const { port } = fixture();
  port.entries.push({ type: "custom", customType: "pi-subagent.state.v1", data: null });
  assert.throws(() => getRecordedRootSessionId(port.entries), /STATE_CORRUPT/);
  assert.throws(() => new StateCore(port), /STATE_CORRUPT/);
});

test("duplicate and noninteger state sequences fail closed", () => {
  for (const sequence of [1, 0, -1, 1.5, NaN]) {
    const { port, state } = fixture();
    port.append("agent", state.getAgent("a"), sequence);
    assert.throws(() => new StateCore(port), /STATE_CORRUPT/);
  }
});

test("invalid state, ancestry and authority cannot be restored for spawning", () => {
  for (const patch of [{ state: "invented" }, { parentAgentId: "a" }, { parentAgentId: "missing" }, { rootSessionId: "other" }]) {
    const { port, state } = fixture();
    port.append("agent", { ...state.getAgent("a"), ...patch }, 3);
    assert.throws(() => new StateCore(port), /STATE_CORRUPT/);
  }
});

test("historical agents and messages do not exhaust lifetime creation or restore quotas", () => {
  const { port, state } = fixture();
  for (let i = 2; i < 130; i++) {
    state.createAgent({ name: `a${i}`, agentId: `a${i}`, parentAgentId: "r", cwd: "/tmp", childSessionFile: `${i}.jsonl` });
    state.markClosed(`a${i}`);
  }
  for (let i = 0; i < 2050; i++) {
    const message = state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: `message ${i}` });
    state.markMessageDelivery(message.messageId, "delivered");
  }
  const restored = new StateCore(port);
  assert.equal(restored.getAgents().length, 130);
  assert.equal(restored.getAgents().filter((agent) => agent.state === "closed").length, 128);
  assert.equal(restored.getMessages().length, 2050);
  restored.createAgent({ name: "new", agentId: "new", parentAgentId: "r", cwd: "/tmp", childSessionFile: "new.jsonl" });
  restored.acceptMessage({ fromAgentId: "r", toAgentId: "new", text: "still usable" });
  assert.equal(new StateCore(port).getAgents().length, 131);
  assert.equal(new StateCore(port).getMessages().length, 2051);
});

test("restored unconfirmed process is not lazily duplicated", async () => {
  const { port, state } = fixture();
  state.markCloseUnconfirmed("a");
  const manager = new AgentManager(port, { create() { throw new Error("must never spawn"); } });
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "hello" }), /STOP_NOT_CONFIRMED/);
  await assert.rejects(manager.resume("a"), /STOP_NOT_CONFIRMED/);
  await assert.rejects(manager.close("a"), /CLOSE_NOT_CONFIRMED/);
  assert.equal(manager.state.getAgent("a")?.state, "unknown");
});

test("shutdown cannot convert an unowned unknown process into stopped", async () => {
  const { port, state } = fixture();
  state.markCloseUnconfirmed("a");
  const manager = new AgentManager(port, { create() { throw new Error("must never spawn"); } });
  await manager.suspend("r");
  assert.equal(manager.state.getAgent("a")?.state, "unknown");
});
