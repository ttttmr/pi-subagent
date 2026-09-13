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

test("resource limits reject before appending native records", () => {
  const { port, state } = fixture();
  for (let i = 2; i < 128; i++) state.createAgent({ name: `a${i}`, agentId: `a${i}`, parentAgentId: "r", cwd: "/tmp", childSessionFile: `${i}.jsonl` });
  let count = port.entries.length;
  assert.throws(() => state.createAgent({ name: "overflow", parentAgentId: "r", cwd: "/tmp", childSessionFile: "overflow.jsonl" }), /AGENT_LIMIT/);
  assert.equal(port.entries.length, count);
  for (let i = 0; i < 2048; i++) state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "bounded" });
  count = port.entries.length;
  assert.throws(() => state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "overflow" }), /MESSAGE_LIMIT/);
  assert.equal(port.entries.length, count);
  assert.equal(new StateCore(port).getAgents().length, 128);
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
