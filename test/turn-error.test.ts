import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentManager } from "../src/core/manager.ts";
import { StateCore } from "../src/core/state.ts";
import { TURN_ERROR_TYPE, turnErrorMessage } from "../src/core/receipt.ts";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";
import { NativeProcessRuntime, type AgentRpc } from "../src/rpc/agent-runtime.ts";
import { RootRuntime } from "../src/extension.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import { childSessionName } from "../src/tool-contract.ts";
import type { AgentRecord, AgentRuntime, TurnErrorReceipt, RuntimeLifecycleEvent } from "../src/core/types.ts";
import type { RpcCommand, RpcEvent, RpcResponse, RpcSpawnOptions } from "../src/rpc/client.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";

class TurnErrorRuntime implements AgentRuntime {
  turnErrors: TurnErrorReceipt[] = [];
  listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
  async start(agent: AgentRecord) { return { sessionFile: agent.childSessionFile, observedAt: "t" }; }
  async send() { return { delivered: true as const }; }
  deliverTurnError(receipt: TurnErrorReceipt) { this.turnErrors.push(receipt); }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async abort() { return { accepted: true, observedAt: "t" }; }
  async close() { return { exited: true, observedAt: "t" }; }
}

function setup() {
  const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const runtimes = new Map<string, TurnErrorRuntime>();
  const manager = new AgentManager(port, { create(agent) {
    const runtime = runtimes.get(agent.agentId) ?? new TurnErrorRuntime();
    runtimes.set(agent.agentId, runtime);
    return runtime;
  } });
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  // The root runtime must be live for turn-error notifications to reach its session.
  const rootRuntime = new TurnErrorRuntime();
  runtimes.set("r", rootRuntime);
  manager.setRuntime("r", rootRuntime);
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, childSessionFile: `${agentId}.jsonl`, cwd: "/tmp" });
  return { manager, port, runtimes, create };
}

test("errored settled turn records the reason and wakes the parent runtime", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: "t" } });
  runtimes.get("a")!.emit({ type: "turn_error", error: "fetch failed", observation: { observedAt: "t" } });
  const agent = manager.state.getAgent("a")!;
  assert.equal(agent.activity, "idle");
  assert.equal(agent.lastTurnError?.error, "fetch failed");
  assert.equal(typeof agent.lastTurnError?.observedAt, "string");
  assert.deepEqual(runtimes.get("r")!.turnErrors, [{ toAgentId: "r", childAgentId: "a", childName: "a", error: "fetch failed", observedAt: "t" }]);
});

test("turn errors from deeper descendants notify their direct parent, not the root", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.emit({ type: "turn_error", error: "fetch failed", observation: { observedAt: "t" } });
  assert.deepEqual(runtimes.get("a")!.turnErrors, [{ toAgentId: "a", childAgentId: "c", childName: "c", error: "fetch failed", observedAt: "t" }]);
  assert.deepEqual(runtimes.get("r")!.turnErrors, []);
});

test("lastTurnError survives a state restore", () => {
  const source = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const manager = new AgentManager(source, { create: () => new TurnErrorRuntime() });
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  void manager.create({ name: "a", agentId: "a", parentAgentId: "r", childSessionFile: "a.jsonl", cwd: "/tmp" });
  manager.state.markTurnError("a", "fetch failed", { observedAt: "t" });
  const replay = new FakeNativeStatePort({ rootSessionId: "root-session" });
  for (const entry of manager.state.nativeEntries()) {
    const envelope = entry.data as { recordType: "agent"; data: unknown; sequence: number };
    replay.append(envelope.recordType, envelope.data, envelope.sequence);
  }
  const restored = new StateCore(replay).getAgent("a");
  assert.equal(restored?.lastTurnError?.error, "fetch failed");
  assert.equal(restored?.activity, "idle");
});

test("turn_error bridge envelope validates", () => {
  assert.equal(isBridgeMessage({ type: "turn_error", toAgentId: "r", childAgentId: "a", childName: "a", error: "fetch failed", observedAt: "t" }), true);
  assert.equal(isBridgeMessage({ type: "turn_error", toAgentId: "r", childAgentId: "a", error: "fetch failed", observedAt: "t" }), true);
  assert.equal(isBridgeMessage({ type: "turn_error", toAgentId: "r", childAgentId: "a", error: "", observedAt: "t" }), false);
  assert.equal(isBridgeMessage({ type: "turn_error", toAgentId: "r", childAgentId: "a", observedAt: "t" }), false);
  assert.equal(isBridgeMessage({ type: "turn_error", toAgentId: "r", childAgentId: "a", error: "e", observedAt: "t", outcome: "dropped" }), false);
});

test("turnErrorMessage carries identifiers, the reason, and a suggested follow-up", () => {
  const { content, details } = turnErrorMessage({ toAgentId: "r", childAgentId: "a", childName: "worker", error: "fetch failed", observedAt: "t" });
  assert.match(content, /Agent turn error: worker \(a\) · fetch failed \(t\)/);
  assert.deepEqual(details, { toAgentId: "r", childAgentId: "a", error: "fetch failed", observedAt: "t", childName: "worker" });
});

test("root runtime injects the turn-error card with a wake-up trigger", () => {
  const calls: { message: Record<string, unknown>; options: Record<string, unknown> }[] = [];
  const runtime = new RootRuntime({
    sendMessage: (message: Record<string, unknown>, options: Record<string, unknown>) => { calls.push({ message, options }); },
  } as never, { observedAt: "t" }, () => "name", 10);
  runtime.deliverTurnError({ toAgentId: "r", childAgentId: "a", childName: "worker", error: "fetch failed", observedAt: "t" });
  runtime.box.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.message.customType, "pi-subagent-turn-error");
  assert.equal(calls[0]!.options.triggerTurn, true);
  assert.equal(calls[0]!.message.display, true);
  assert.equal((calls[0]!.message.details as Record<string, unknown>).childAgentId, "a");
});

/** No real Pi process; events are pushed through the RPC seam directly. */
class ErrorRpc implements AgentRpc {
  exited = false;
  pid = 4242;
  constructor(private readonly getState: () => Promise<RpcResponse>) {}
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  onEvent(listener: (event: RpcEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async request(command: RpcCommand): Promise<RpcResponse> {
    if (command.type !== "get_state") return { type: "response", command: command.type, success: true };
    return this.getState();
  }
  async close() { return { code: 0, signal: null }; }
  emit(event: RpcEvent) { for (const listener of this.listeners) listener(event); }
}

test("native runtime turns a settled error turn into a turn_error event, exactly once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-turn-error-"));
  const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
  await bridge.listen();
  const agent: AgentRecord = {
    agentId: "turn-child", name: "Turn child", parentAgentId: "r", rootSessionId: "r",
    childSessionFile: join(dir, "child.jsonl"), cwd: dir, state: "starting", activity: "idle",
    createdAt: "t", updatedAt: "t",
  };
  const rpc = new ErrorRpc(async () => {
    await client!.connect();
    return { type: "response", command: "get_state", success: true, data: { sessionFile: agent.childSessionFile, sessionName: childSessionName(agent.name) } };
  });
  let client: BridgeClient | undefined;
  const runtime = new NativeProcessRuntime({
    piCommand: "unused", childExtensionPath: "unused", bridge, parentPid: process.pid,
    parentIdentity: getProcessIdentity(process.pid)!,
    spawnRpc: (options: RpcSpawnOptions): AgentRpc => {
      client = new BridgeClient(bridge.path, agent.agentId, options.env!.PI_SUBAGENT_BRIDGE_SECRET!, options.env!.PI_SUBAGENT_CONNECTION_ID!);
      return rpc;
    },
  });
  const events: RuntimeLifecycleEvent[] = [];
  try {
    await runtime.start(agent);
    runtime.onLifecycleEvent((event) => events.push(event));
    rpc.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "fetch failed" }] });
    rpc.emit({ type: "agent_settled" });
    assert.equal(events.filter((event) => event.type === "turn_error").length, 1);
    const error = events.find((event) => event.type === "turn_error");
    if (error?.type === "turn_error") assert.equal(error.error, "fetch failed");
    assert.equal(events.some((event) => event.type === "settled"), true);
    // A settled non-error turn clears the buffer: no new turn_error and no re-emit.
    rpc.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "toolUse" }] });
    rpc.emit({ type: "agent_settled" });
    assert.equal(events.filter((event) => event.type === "turn_error").length, 1);
    // An auto-retry that succeeds after an errored run must not raise a false alarm.
    rpc.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "transient" }] });
    rpc.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop" }] });
    rpc.emit({ type: "agent_settled" });
    assert.equal(events.filter((event) => event.type === "turn_error").length, 1);
  } finally {
    await runtime.close(agent);
    client?.close();
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
