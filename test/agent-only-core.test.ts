import test from "node:test";
import assert from "node:assert/strict";
import { AgentManager } from "../src/core/manager.ts";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import type { AgentRecord, AgentRuntime, MessageRecord, RuntimeLifecycleEvent } from "../src/core/types.ts";

class Runtime implements AgentRuntime {
  starts = 0; sends: MessageRecord[] = []; aborts = 0; closes = 0;
  listeners: ((event: RuntimeLifecycleEvent) => void)[] = [];
  startGate?: Promise<void>;
  async start() { this.starts++; await this.startGate; return { observedAt: new Date().toISOString() }; }
  async send(_agent: AgentRecord, message: MessageRecord) { this.sends.push(message); return { delivered: true }; }
  async abort() { this.aborts++; return { accepted: true, observedAt: new Date().toISOString() }; }
  async close() { this.closes++; return { exited: true, observedAt: new Date().toISOString() }; }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.push(listener); return () => {}; }
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
}
function fixture() {
  const port = new FakeNativeStatePort({ rootSessionId: "native-root" });
  const runtimes = new Map<string, Runtime>();
  const manager = new AgentManager(port, { create: (agent) => { const runtime = new Runtime(); runtimes.set(agent.agentId, runtime); return runtime; } });
  manager.registerRoot({ agentId: "r", name: "Root", childSessionFile: "/r.jsonl", cwd: "/tmp" });
  const root = new Runtime(); manager.setRuntime("r", root); runtimes.set("r", root);
  const create = (agentId: string, parentAgentId = "r") => manager.create({ agentId, name: "Research", parentAgentId, childSessionFile: `/${agentId}.jsonl`, cwd: "/tmp", model: { provider: "p", id: "m" }, thinkingLevel: "high" });
  return { port, manager, runtimes, create };
}

test("Agent-only creation is idle, name need not be unique, messages have no business fields", async () => {
  const { manager, create, runtimes, port } = fixture();
  await create("a"); await create("c", "a");
  assert.equal(manager.state.getAgent("a")?.state, "open");
  assert.equal(manager.state.getAgent("a")?.activity, "idle");
  assert.equal(runtimes.get("a")?.sends.length, 0);
  const message = await manager.send({ fromAgentId: "c", toAgentId: "a", text: "Question" });
  assert.equal(message.status, "delivered"); assert.equal(message.delivery, "followUp");
  assert.ok(!("taskId" in message)); assert.ok(!("kind" in message));
  assert.ok(port.entries.every((entry) => (entry.data as { version: number }).version === 2));
  assert.equal("assign" in manager, false);
});

test("lifecycle and activity are independent and native idle never claims success", async () => {
  const { manager, create, runtimes } = fixture(); await create("a");
  const runtime = runtimes.get("a")!;
  runtime.emit({ type: "activity", activity: "tool", observation: { observedAt: "now" } });
  assert.equal(manager.state.getAgent("a")?.state, "open");
  assert.equal(manager.state.getAgent("a")?.activity, "tool");
  runtime.emit({ type: "settled", observation: { observedAt: "later" } });
  assert.equal(manager.state.getAgent("a")?.activity, "idle");
  assert.equal("latestTask" in manager.state.agentStatus("a"), false);
});

test("caller-relative list has fixed self/parent headers and pages only descendants", async () => {
  const { manager, create } = fixture(); await create("a"); await create("c", "a"); await create("d", "c"); await create("sibling");
  const page = manager.state.listAgents("a", { recursive: true, limit: 1 });
  assert.equal(page.self.agentId, "a"); assert.equal(page.parent?.agentId, "r");
  // Creation-time ordering, newest first: the grandchild d was created after c.
  assert.deepEqual(page.agents.map((agent) => [agent.agentId, agent.relation]), [["d", "descendant"]]);
  const next = manager.state.listAgents("a", { recursive: true, limit: 1, page: 2 });
  assert.deepEqual(next.agents.map((agent) => [agent.agentId, agent.relation]), [["c", "child"]]);
  assert.equal(next.hasMore, false);
  await assert.rejects(manager.send({ fromAgentId: "c", toAgentId: "sibling", text: "forbidden" }), /MESSAGE_FORBIDDEN/);
});

test("interrupt preserves subtree and supports later input; close needs explicit ordered resume", async () => {
  const { manager, create, runtimes } = fixture(); await create("a"); await create("c", "a");
  await manager.interrupt("r", "a");
  assert.equal(runtimes.get("a")?.aborts, 1); assert.equal(runtimes.get("c")?.closes, 0);
  await manager.send({ fromAgentId: "r", toAgentId: "a", text: "continue", delivery: "steer" });
  assert.equal(runtimes.get("a")?.sends[0]?.delivery, "steer");
  await manager.close("a");
  assert.equal(manager.state.getAgent("a")?.state, "closed"); assert.equal(manager.state.getAgent("c")?.state, "closed");
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "c", text: "no implicit resume" }), /AGENT_CLOSED/);
  await assert.rejects(manager.resume("c"), /AGENT_CLOSED/);
  const old = manager.state.getAgent("c")!;
  await manager.resume("a"); await manager.resume("c");
  assert.equal(manager.state.getAgent("c")?.childSessionFile, old.childSessionFile);
  assert.deepEqual(manager.state.getAgent("c")?.model, old.model);
  assert.equal(runtimes.get("c")?.sends.length, 0);
});

test("restore never starts, writes or replays; send wakes stopped ancestors using original IDs", async () => {
  const { manager, create, port } = fixture(); await create("a"); await create("c", "a");
  await manager.send({ fromAgentId: "a", toAgentId: "c", text: "old input" });
  await manager.suspend("r"); const count = port.entries.length;
  const started: string[] = [];
  const restored = new AgentManager(port, { create: (agent) => { started.push(agent.agentId); return new Runtime(); } });
  assert.equal(port.entries.length, count); assert.deepEqual(started, []);
  restored.registerRoot({ agentId: "r", name: "Root", childSessionFile: "/r.jsonl", cwd: "/tmp" }); restored.setRuntime("r", new Runtime());
  await restored.send({ fromAgentId: "r", toAgentId: "c", text: "new input" });
  assert.deepEqual(started, ["a", "c"]); assert.equal(restored.state.getMessages("c").length, 2);
});

test("v1 restores only Agent/Message projection; arbitrary task body ignored after envelope validation", async () => {
  const { port, create, manager } = fixture(); await create("a");
  await manager.send({ fromAgentId: "r", toAgentId: "a", text: "legacy" });
  for (const entry of port.entries) {
    const envelope = entry.data as { version: number; recordType: string; data: Record<string, unknown> };
    envelope.version = 1;
    if (envelope.recordType === "agent") {
      envelope.data.status = envelope.data.state === "open" ? "running" : envelope.data.state;
      delete envelope.data.state; delete envelope.data.activity; delete envelope.data.name;
      envelope.data.tools = ["task_complete", "agent_assign"];
    } else if (envelope.recordType === "message") {
      envelope.data.kind = "reply"; envelope.data.taskId = "historical-task"; envelope.data.replyTo = "old"; envelope.data.status = "responded";
    }
  }
  port.entries.push({ type: "custom", customType: "pi-subagent.state.v1", data: { version: 1, kind: "pi-subagent-state", rootSessionId: port.rootSessionId, sequence: port.entries.length + 1, recordType: "task", data: { doNotExecute: true } } });
  const before = JSON.stringify(port.entries);
  const state = new StateCore(port);
  assert.equal(JSON.stringify(port.entries), before);
  assert.equal(state.getAgent("a")?.name, "Agent a"); assert.equal(state.getAgent("a")?.state, "stopped");
  assert.equal("tools" in state.getAgent("a")!, false); assert.equal("taskId" in state.getMessages("a")[0]!, false);
  assert.equal(state.getMessages("a")[0]?.status, "delivered");
  (port.entries.at(-1)!.data as { version: number }).version = 2;
  assert.throws(() => new StateCore(port), /STATE_CORRUPT/);
});

test("corrupt ancestry and duplicate envelope sequences fail closed", async () => {
  const { port, create } = fixture(); await create("a");
  const before = structuredClone(port.entries);
  port.entries.push(structuredClone(port.entries.at(-1)!));
  assert.throws(() => new StateCore(port), /STATE_CORRUPT/);
  port.entries.splice(0, port.entries.length, ...before);
  (port.entries.at(-1)!.data as { data: { parentAgentId: string } }).data.parentAgentId = "a";
  assert.throws(() => new StateCore(port), /cyclic agent ancestry/);
});

test("unknown process cannot spawn or be implicitly closed", async () => {
  const { manager, create, port } = fixture(); await create("a"); manager.state.markCloseUnconfirmed("a");
  const restored = new AgentManager(port, { create: () => { throw new Error("must not spawn"); } });
  await assert.rejects(restored.resume("a"), /STOP_NOT_CONFIRMED/);
  await assert.rejects(restored.send({ fromAgentId: "r", toAgentId: "a", text: "no duplicate" }), /STOP_NOT_CONFIRMED/);
  await assert.rejects(restored.close("a"), /CLOSE_NOT_CONFIRMED/);
});

test("persistence failure cannot prevent parent-exit cleanup of siblings", async () => {
  const { manager, create, runtimes, port } = fixture(); await create("a"); await create("c", "a"); await create("b");
  port.setPersistenceReady(false);
  await assert.rejects(manager.suspend("r"), /SUBTREE_CLEANUP_INCOMPLETE/);
  for (const id of ["r", "a", "b", "c"]) assert.equal(runtimes.get(id)?.closes, 1);
  assert.throws(() => manager.assertHealthy(), /LIFECYCLE_PERSISTENCE_FAILED/);
});

test("late events from replaced runtime cannot mutate resumed Agent", async () => {
  const { manager, create, runtimes } = fixture(); await create("a"); const old = runtimes.get("a")!;
  await manager.close("a"); await manager.resume("a");
  old.emit({ type: "exit", reason: "unknown", observation: { observedAt: "late" } });
  assert.equal(manager.state.getAgent("a")?.state, "open");
});
