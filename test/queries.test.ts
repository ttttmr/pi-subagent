import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { readAgentHistory } from "../src/native/agent-history.ts";

function setup() {
  const manager = new AgentManager(new FakeNativeStatePort({ rootSessionId: "query-root" }), { create() { throw new Error("queries must not spawn"); } });
  manager.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  manager.state.createAgent({ name: "a", agentId: "a", parentAgentId: "r", cwd: "/tmp", childSessionFile: "a.jsonl" });
  manager.state.createAgent({ name: "c", agentId: "c", parentAgentId: "a", cwd: "/tmp", childSessionFile: "c.jsonl" });
  const accept = (messageId: string, text = "hello") => manager.state.acceptMessage({ messageId, fromAgentId: "r", toAgentId: "a", text });
  const read = (options: { cursor?: string; limit?: number } = {}) => readAgentHistory(manager.state, "r", "a", { types: ["agent_message"], ...options });
  return { manager, accept, read };
}

test("history pages bound count and text with no silent invalid cursor reset", () => {
  const { manager, accept, read } = setup();
  for (let i = 0; i < 5; i++) accept(`m${i}`, "x".repeat(65_536));
  const first = read({ limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.hasMore, true);
  assert.ok(JSON.stringify(first).length < 40_000);
  const second = read({ cursor: first.nextCursor, limit: 1 });
  assert.equal(second.items[0]?.messageId, "m2");
  const rest = read({ cursor: second.nextCursor });
  assert.equal(rest.items.length, 2);
  assert.equal(read({ cursor: rest.nextCursor }).items.length, 0);
  assert.throws(() => read({ cursor: "invalid" }), /CURSOR_INVALID/);
  assert.throws(() => read({ limit: 101 }), /QUERY_LIMIT_INVALID/);
  assert.throws(() => readAgentHistory(manager.state, "r", "missing"), /AGENT_NOT_FOUND/);
});

test("recursive child pages retain stopped/closed Agents without spawning", () => {
  const { manager } = setup();
  manager.state.markStopped("a", "normal"); manager.state.markClosed("c");
  assert.deepEqual(manager.state.listAgents("r").agents.map((agent) => agent.agentId), ["a"]);
  const first = manager.state.listAgents("r", { recursive: true, limit: 1 });
  const last = manager.state.listAgents("r", { recursive: true, cursor: first.nextCursor });
  assert.deepEqual(last.agents.map((agent) => agent.agentId), ["c"]);
  assert.equal(last.agents[0]?.state, "closed");
  assert.throws(() => manager.state.listAgents("r", { cursor: "invalid" }), /QUERY_CURSOR_INVALID/);
});

test("read returns immediately and its empty cursor observes later appends", () => {
  const { accept, read } = setup();
  const empty = read();
  assert.equal(empty.items.length, 0);
  accept("wake");
  const next = read({ cursor: empty.nextCursor });
  assert.equal(next.items[0]?.messageId, "wake");
  assert.equal(read({ cursor: next.nextCursor }).items.length, 0);
});

test("status is a bounded execution summary rather than message history or business status", () => {
  const { manager, accept } = setup();
  accept("first"); accept("last");
  const status = manager.state.agentStatus("a");
  assert.equal(status.messageCount, 2);
  assert.equal("messages" in status, false);
  assert.equal("latestMessage" in status, false);
  assert.equal("tasks" in status, false);
});

test("list state filter applies to children only and defaults to no filter", () => {
  const { manager } = setup();
  manager.state.markStopped("a", "normal");
  assert.deepEqual(manager.state.listAgents("r").agents.map((agent) => agent.agentId), ["a"]);
  assert.deepEqual(manager.state.listAgents("r", { states: ["stopped"] }).agents.map((agent) => agent.agentId), ["a"]);
  assert.deepEqual(manager.state.listAgents("r", { states: ["open"] }).agents, []);
  assert.deepEqual(manager.state.listAgents("r", { recursive: true, states: ["starting"] }).agents.map((agent) => agent.agentId), ["c"]);
  assert.deepEqual(manager.state.listAgents("r", { recursive: true, states: ["stopped", "starting"] }).agents.map((agent) => agent.agentId), ["a", "c"]);
  const headers = manager.state.listAgents("a", { states: ["closed"] });
  assert.equal(headers.self.agentId, "a");
  assert.equal(headers.parent?.agentId, "r");
  assert.throws(() => manager.state.listAgents("r", { states: [] }), /QUERY_STATES_INVALID/);
  assert.throws(() => manager.state.listAgents("r", { states: ["bogus"] }), /QUERY_STATES_INVALID/);
});

test("list exclude filter drops states before paging and combines with the include filter", () => {
  const { manager } = setup();
  manager.state.markStopped("a", "normal");
  assert.deepEqual(manager.state.listAgents("r", { excludeStates: ["stopped"] }).agents, []);
  assert.deepEqual(manager.state.listAgents("r", { recursive: true, excludeStates: ["starting"] }).agents.map((agent) => agent.agentId), ["a"]);
  assert.deepEqual(manager.state.listAgents("r", { recursive: true, states: ["stopped", "starting"], excludeStates: ["starting"] }).agents.map((agent) => agent.agentId), ["a"]);
  // Exclusion shrinks the candidate set first, so a page is never left short by dropped states.
  const page = manager.state.listAgents("r", { recursive: true, excludeStates: ["stopped"], limit: 1 });
  assert.deepEqual(page.agents.map((agent) => agent.agentId), ["c"]);
  assert.equal(page.hasMore, false);
  assert.throws(() => manager.state.listAgents("r", { excludeStates: [] }), /QUERY_STATES_INVALID/);
  assert.throws(() => manager.state.listAgents("r", { excludeStates: ["bogus"] }), /QUERY_STATES_INVALID/);
});
