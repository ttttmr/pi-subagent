import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import type { AgentRuntime, OutcomeReceipt, RuntimeLifecycleEvent, RuntimeObservation } from "../src/core/types.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
const observation = (): RuntimeObservation => ({ observedAt: new Date().toISOString() });
class ControlledRuntime implements AgentRuntime {
  startGate?: Promise<RuntimeObservation>;
  sendGate?: Promise<{ delivered: boolean }>;
  closeConfirmed = true;
  closeGate?: Promise<void>;
  closeExited?: boolean;
  startError?: Error;
  emitStartExit = false;
  emitCloseExit = false;
  closeCalls = 0;
  receipts: OutcomeReceipt[] = [];
  readonly startEntered = deferred<void>();
  readonly sendEntered = deferred<void>();
  sends = 0;
  aborts = 0;
  closes = 0;
  listener?: (event: RuntimeLifecycleEvent) => void;
  async start() {
    this.startEntered.resolve();
    if (this.emitStartExit) this.listener?.({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
    if (this.startError) throw this.startError;
    return this.startGate ?? observation();
  }
  async send() { this.sends++; this.sendEntered.resolve(); return this.sendGate ?? { delivered: true }; }
  async abort() { this.aborts++; return { accepted: true, observedAt: observation().observedAt }; }
  deliverOutcomeReceipt(receipt: OutcomeReceipt) { this.receipts.push(receipt); }
  async close() {
    this.closes++; this.closeCalls++;
    if (this.closeGate) await this.closeGate;
    if (this.emitCloseExit) this.listener?.({ type: "exit", reason: "normal", observation: { observedAt: "close-exit" } });
    return { exited: this.closeExited ?? this.closeConfirmed, observedAt: observation().observedAt };
  }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listener = listener; return () => {}; }
}
function setup() {
  const runtimes = new Map<string, ControlledRuntime>();
  const port = new FakeNativeStatePort({ rootSessionId: "root" });
  const manager = new AgentManager(port, { create(agent) {
    const runtime = runtimes.get(agent.agentId) ?? new ControlledRuntime();
    runtimes.set(agent.agentId, runtime);
    return runtime;
  } });
  manager.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, cwd: "/tmp", childSessionFile: `${agentId}.jsonl` });
  const send = (text = "work") => manager.send({ fromAgentId: "r", toAgentId: "a", text });
  return { manager, runtimes, port, create, send };
}

test("confirmed close after its exit event remains stopped and can restore", async () => {
  const { manager, runtimes, create, port } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  runtime.close = async () => {
    runtime.listener?.({ type: "exit", reason: "normal", observation: observation() });
    return { exited: true, observedAt: observation().observedAt };
  };
  await manager.suspend("a");
  assert.equal(manager.state.getAgent("a")?.state, "stopped");
  const restored = new AgentManager(port, { create: () => new ControlledRuntime() });
  assert.equal((await restored.send({ fromAgentId: "r", toAgentId: "a", text: "wake" })).status, "delivered");
});

test("acceptance is persisted before lazy startup and only flips to unknown on restore", async () => {
  const { manager, runtimes, create, port } = setup();
  await create("a"); manager.stop("a", "normal");
  const gate = deferred<RuntimeObservation>();
  runtimes.get("a")!.startGate = gate.promise;
  const sending = manager.send({ messageId: "accepted-before-wake", fromAgentId: "r", toAgentId: "a", text: "hello" });
  assert.equal(manager.state.getMessage("accepted-before-wake")?.status, "accepted");
  const restored = new AgentManager(port, { create() { throw new Error("restore must not spawn"); } });
  assert.equal(restored.state.getMessage("accepted-before-wake")?.status, "unknown");
  gate.resolve(observation());
  await sending;
});

test("interrupt does not discard a message already in flight", async () => {
  const { manager, runtimes, create, send } = setup();
  await create("a");
  // Hold the send inside the runtime so the interrupt lands while it is in flight.
  const gate = deferred<{ delivered: boolean }>(); runtimes.get("a")!.sendGate = gate.promise;
  const sending = send(); await runtimes.get("a")!.sendEntered.promise;
  assert.equal((await manager.interrupt("r", "a")).accepted, true);
  assert.equal(runtimes.get("a")!.aborts, 1);
  gate.resolve({ delivered: true });
  // Interrupt pauses the turn, not the delivery: the in-flight send still lands.
  assert.equal((await sending).status, "delivered");
  assert.equal(runtimes.get("a")!.sends, 1);
  assert.equal(manager.state.getAgent("a")?.state, "open");
  assert.equal((await send("later")).status, "delivered");
});

test("close does not let an in-flight unread delivery resurrect a dropped message", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const gate = deferred<{ delivered: boolean }>();
  runtimes.get("a")!.sendGate = gate.promise;
  const sending = manager.send({ messageId: "in-flight-close", fromAgentId: "r", toAgentId: "a", text: "work" });
  await runtimes.get("a")!.sendEntered.promise;
  const closing = manager.close("a", "r");
  await closing;
  assert.equal(manager.state.getMessage("in-flight-close")?.status, "dropped");
  gate.resolve({ delivered: true });
  assert.equal((await sending).status, "dropped");
  assert.equal(manager.state.getMessage("in-flight-close")?.status, "dropped");
});

test("late delivery after stop does not emit a contradictory delivered receipt", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const rootRuntime = new ControlledRuntime();
  manager.setRuntime("r", rootRuntime);
  const gate = deferred<{ delivered: boolean }>();
  runtimes.get("a")!.sendGate = gate.promise;
  const sending = manager.send({ messageId: "late-stop", fromAgentId: "r", toAgentId: "a", text: "work" });
  await runtimes.get("a")!.sendEntered.promise;
  manager.stop("a", "parent_exit");
  assert.equal(manager.state.getMessage("late-stop")?.status, "dropped");
  runtimes.get("a")!.listener?.({ type: "delivered", messageId: "late-stop", observation: observation() });
  assert.equal(manager.state.getMessage("late-stop")?.status, "dropped");
  gate.resolve({ delivered: true });
  assert.equal((await sending).status, "dropped");
  assert.deepEqual(rootRuntime.receipts.map((receipt) => receipt.outcome), ["dropped"]);
});

test("closed ancestors prevent resume and failed resume preserves closed state", async () => {
  const { manager, create } = setup();
  await create("a"); await create("c", "a");
  await manager.close("a");
  await assert.rejects(manager.resume("c"), /AGENT_CLOSED: a/);
  assert.equal(manager.state.getAgent("c")?.state, "closed");
});

test("creation configuration remains fixed across messages, close, resume and restore", async () => {
  const { manager, port, send } = setup();
  const model = { provider: "fixture", id: "fake-model" };
  await manager.create({ name: "configured", agentId: "a", parentAgentId: "r", cwd: "/tmp", childSessionFile: "a.jsonl", model, thinkingLevel: "high" });
  await send(); await manager.interrupt("r", "a"); await manager.close("a"); await manager.resume("a");
  const restored = new AgentManager(port, { create() { throw new Error("must not spawn"); } });
  for (const state of [manager.state, restored.state]) {
    assert.deepEqual(state.getAgent("a")?.model, model);
    assert.equal(state.getAgent("a")?.thinkingLevel, "high");
    assert.equal(state.getAgent("a")?.name, "configured");
  }
});

test("busy input does not configure, close or interrupt the recipient or its descendants", async () => {
  const { manager, runtimes, create, send } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("a")!.listener?.({ type: "activity", activity: "tool", observation: observation() });
  await send("follow up");
  for (const id of ["a", "c"]) {
    assert.equal(runtimes.get(id)!.closes, 0);
    assert.equal(runtimes.get(id)!.aborts, 0);
  }
  assert.equal(manager.state.getAgent("a")?.activity, "tool");
});

test("suspend preserves relations and concurrent wake waits for old process exit", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  const gate = deferred<void>(); runtimes.get("c")!.closeGate = gate.promise;
  const suspending = manager.suspend("a");
  let delivered = false;
  const sending = manager.send({ fromAgentId: "r", toAgentId: "c", text: "wake" }).then((result) => { delivered = true; return result; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(delivered, false);
  assert.equal(manager.state.getAgent("c")?.state, "stopped");
  gate.resolve(); await suspending;
  assert.equal((await sending).status, "delivered");
  assert.notEqual(manager.state.getAgent("a")?.state, "closed");
  assert.equal(manager.state.getAgent("c")?.parentAgentId, "a");
});

test("suspend during restored startup cannot report open after confirmed process exit", async () => {
  const { manager, port, create } = setup();
  await create("a");
  const gate = deferred<RuntimeObservation>();
  const runtime = new ControlledRuntime(); runtime.startGate = gate.promise;
  const restored = new AgentManager(port, { create: (agent) => agent.agentId === "a" ? runtime : new ControlledRuntime() });
  const sending = restored.send({ fromAgentId: "r", toAgentId: "a", text: "wake" });
  await runtime.startEntered.promise;
  const suspending = restored.suspend("a");
  gate.resolve(observation());
  assert.equal((await sending).status, "dropped");
  await suspending;
  assert.equal(restored.state.getAgent("a")?.state, "stopped");
  assert.equal(runtime.sends, 0);
  assert.equal(runtime.closes, 1);
});

test("create-close race cannot revive a closed Agent", async () => {
  const { manager, runtimes, create } = setup();
  const gate = deferred<RuntimeObservation>(); const runtime = new ControlledRuntime();
  runtime.startGate = gate.promise; runtimes.set("a", runtime);
  const creating = create("a");
  const rejected = assert.rejects(creating, /AGENT_CLOSED/);
  await runtime.startEntered.promise;
  const closing = manager.close("a");
  assert.equal(manager.state.getAgent("a")?.state, "closing");
  gate.resolve(observation()); await rejected; await closing;
  assert.equal(manager.state.getAgent("a")?.state, "closed");
  assert.equal(runtime.closes, 1);
});

test("close before child startup rejects create rather than reporting successful creation", async () => {
  const { manager, runtimes, create } = setup();
  const creating = create("a");
  const rejected = assert.rejects(creating, /AGENT_CLOSED/);
  await manager.close("a");
  await rejected;
  assert.equal(manager.state.getAgent("a")?.state, "closed");
  assert.equal(runtimes.has("a"), false);
});

test("interrupt is not blocked behind pending delivery and leaves descendants untouched", async () => {
  const { manager, runtimes, create, send } = setup();
  await create("a"); await create("c", "a");
  const gate = deferred<{ delivered: boolean }>(); runtimes.get("a")!.sendGate = gate.promise;
  const sending = send(); await runtimes.get("a")!.sendEntered.promise;
  try {
    assert.equal((await manager.interrupt("r", "a")).accepted, true);
    assert.equal(runtimes.get("a")!.aborts, 1);
    assert.equal(runtimes.get("c")!.aborts, 0);
    assert.equal(runtimes.get("c")!.closes, 0);
  } finally { gate.resolve({ delivered: true }); await sending; }
});

test("startup process exit is not overwritten as spawn_failed", async () => {
  const { manager, runtimes, create } = setup();
  const runtime = new ControlledRuntime();
  runtime.emitStartExit = true;
  runtime.startError = new Error("get_state failed");
  runtimes.set("a", runtime);
  await assert.rejects(create("a"), /get_state failed/);
  const agent = manager.state.getAgent("a")!;
  assert.equal(agent.state, "stopped");
  assert.equal(agent.stopReason, "unknown");
  assert.equal(agent.lastObservation?.observedAt, "exit");
});

test("parent-exit stopReason survives the child close exit event", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.emitCloseExit = true;
  await manager.suspend("a");
  assert.equal(manager.state.getAgent("c")?.state, "stopped");
  assert.equal(manager.state.getAgent("c")?.stopReason, "parent_exit");
});

test("suspend and explicit close share one close operation", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  const first = deferred<void>();
  runtime.close = async () => {
    runtime.closes++; runtime.closeCalls++; await first.promise; return { exited: true, observedAt: "first" };
  };
  const suspending = manager.suspend("a");
  await Promise.resolve();
  const closing = manager.close("a");
  await Promise.resolve(); await Promise.resolve();
  assert.equal(runtime.closeCalls, 1);
  first.resolve();
  await Promise.allSettled([suspending, closing]);
  assert.equal(manager.state.getAgent("a")?.state, "closed");
  assert.equal(runtime.closeCalls, 1);
});

test("parent close cannot overwrite unconfirmed child exit", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.closeConfirmed = false;
  await assert.rejects(manager.close("a"), /CLOSE_NOT_CONFIRMED/);
  assert.equal(manager.state.getAgent("a")?.state, "closed");
  assert.equal(manager.state.getAgent("c")?.state, "unknown");
});

test("late delivery evidence cannot be downgraded by timeout result", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const gate = deferred<{ delivered: boolean }>(); const runtime = runtimes.get("a")!;
  runtime.sendGate = gate.promise;
  const sending = manager.send({ messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello" });
  await runtime.sendEntered.promise;
  runtime.listener?.({ type: "delivered", messageId: "m", observation: observation() });
  gate.resolve({ delivered: false });
  assert.equal((await sending).status, "delivered");
});

test("restored accepted messages are unknown and never replayed", async () => {
  const { manager, runtimes, port, create } = setup();
  await create("a"); const gate = deferred<{ delivered: boolean }>();
  runtimes.get("a")!.sendGate = gate.promise;
  const sending = manager.send({ messageId: "m", fromAgentId: "r", toAgentId: "a", text: "work" });
  await runtimes.get("a")!.sendEntered.promise;
  let spawns = 0;
  const restored = new AgentManager(port, { create() { spawns++; return new ControlledRuntime(); } });
  assert.equal(restored.state.getAgent("a")?.state, "stopped");
  assert.equal(restored.state.getMessage("m")?.status, "unknown");
  assert.equal(spawns, 0);
  gate.resolve({ delivered: false }); await sending;
});

test("native settlement records idle but no business outcome or outgoing report", async () => {
  const { manager, runtimes, create, send } = setup();
  await create("a"); await send();
  const before = manager.state.getMessages().length;
  runtimes.get("a")!.listener?.({ type: "settled", observation: observation() });
  assert.equal(manager.state.getAgent("a")?.state, "open");
  assert.equal(manager.state.getAgent("a")?.activity, "idle");
  assert.equal(manager.state.getMessages().length, before);
  assert.equal("outcome" in manager.state.agentStatus("a"), false);
});

test("a later message has its own receipt and does not mutate earlier conversation status", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  await manager.send({ messageId: "q", fromAgentId: "a", toAgentId: "r", text: "question" });
  runtimes.get("a")!.sendGate = Promise.resolve({ delivered: false });
  const reply = await manager.send({ messageId: "reply", fromAgentId: "r", toAgentId: "a", text: "answer" });
  assert.equal(reply.status, "unknown");
  runtimes.get("a")!.listener?.({ type: "delivered", messageId: "reply", observation: observation() });
  assert.equal(manager.state.getMessage("reply")?.status, "delivered");
  assert.equal(manager.state.getMessage("q")?.status, "delivered");
});

test("new native activity supersedes earlier settlement without a task correlation protocol", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); const runtime = runtimes.get("a")!;
  runtime.listener?.({ type: "settled", observation: observation() });
  runtime.listener?.({ type: "activity", activity: "generating", observation: observation() });
  assert.equal(manager.state.getAgent("a")?.activity, "generating");
  runtime.listener?.({ type: "activity", activity: "compacting", observation: observation() });
  assert.equal(manager.state.getAgent("a")?.activity, "compacting");
  runtime.listener?.({ type: "settled", observation: observation() });
  assert.equal(manager.state.getAgent("a")?.activity, "idle");
});

test("a send during the interrupt window is rejected, and succeeds once it settles", async () => {
  const { manager, runtimes, create, send } = setup();
  await create("a");
  // Hold the abort open so the interrupt window is observable.
  let releaseAbort!: () => void;
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
  runtimes.get("a")!.abort = async () => { await abortGate; runtimes.get("a")!.aborts++; return { accepted: true, observedAt: observation().observedAt }; };
  const interrupting = manager.interrupt("r", "a");
  // The window is open: a new send must not enter the registry while the turn is being paused.
  await assert.rejects(send("during"), /AGENT_INTERRUPTING/);
  releaseAbort();
  assert.equal((await interrupting).accepted, true);
  // Once the interrupt settles, the same send path works again.
  assert.equal((await send("after")).status, "delivered");
});

test("a pending interrupt keeps the child's own activity instead of claiming idle", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  // The child reports busy, then the interrupt times out while its queue is still draining.
  manager.state.markActivity("a", "tool");
  runtime.abort = async () => ({ accepted: true, observedAt: observation().observedAt, error: "PI_SUBAGENT_ABORT_PENDING: pause requested, completion unconfirmed" });
  const result = await manager.interrupt("r", "a");
  assert.equal(result.accepted, true);
  assert.equal(manager.state.getAgent("a")?.activity, "tool", "a draining child is still busy, so readState keeps saying queued");
});

test("a settled interrupt marks the child idle", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  manager.state.markActivity("a", "tool");
  const result = await manager.interrupt("r", "a");
  assert.equal(result.accepted, true);
  assert.equal(manager.state.getAgent("a")?.activity, "idle");
});
