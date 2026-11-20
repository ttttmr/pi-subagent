import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { depositReloadHandoff, removeStaleFifos, takeReloadHandoff } from "../src/native/reload-handoff.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { childSessionName } from "../src/tool-contract.ts";
import { CHILD_RELOAD_COMMAND, CHILD_RELOAD_FAILED_PREFIX } from "../src/core/types.ts";
import { NativeProcessRuntime, type AgentRpc } from "../src/rpc/agent-runtime.ts";
import type { RpcEvent, RpcHandoffRecord, RpcResponse } from "../src/rpc/client.ts";
import type { AgentRecord, AgentRuntime, AgentRuntimeHandoff, RuntimeLifecycleEvent, RuntimeObservation } from "../src/core/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const observation = (): RuntimeObservation => ({ pid: 1, observedAt: new Date().toISOString() });
const rpcRecord = (pid = 1): RpcHandoffRecord => ({ pid, processIdentity: "id", fifoIn: "/nonexistent/in", fifoOut: "/nonexistent/out", stdoutRemainder: "" });

class HandoffRuntime implements AgentRuntime {
  detachable = true;
  detaches = 0;
  closes = 0;
  attachError?: Error;
  async start() { return observation(); }
  async send() { return { delivered: true }; }
  async abort() { return { accepted: true, observedAt: observation().observedAt }; }
  async close() { this.closes++; return { exited: true, observedAt: observation().observedAt }; }
  onLifecycleEvent(_listener: (event: RuntimeLifecycleEvent) => void) { return () => {}; }
  get detach() {
    if (!this.detachable) return undefined;
    return async (agent: AgentRecord): Promise<AgentRuntimeHandoff> => { this.detaches++; return { agentId: agent.agentId, connectionId: `${agent.agentId}-c`, secret: "s", rpc: rpcRecord() }; };
  }
}

function tree() {
  const runtimes = new Map<string, HandoffRuntime>();
  const port = new FakeNativeStatePort({ rootSessionId: "root" });
  const factory = { create(agent: AgentRecord) { const runtime = runtimes.get(agent.agentId) ?? new HandoffRuntime(); runtimes.set(agent.agentId, runtime); return runtime; } };
  const manager = new AgentManager(port, factory);
  manager.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, cwd: "/tmp", childSessionFile: `${agentId}.jsonl` });
  return { manager, runtimes, port, factory, create };
}

test("restore keeps handed-off children open with their unread messages; others are downgraded", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b"); await create("c", "a");
  manager.state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "for a" });
  manager.state.acceptMessage({ fromAgentId: "r", toAgentId: "b", text: "for b" });
  manager.state.markActivity("a", "tool", undefined, "bash");
  const next = new AgentManager(port, { create: () => new HandoffRuntime() }, undefined, undefined, undefined, { liveAgentIds: new Set(["a", "c", "r"]) });
  assert.equal(next.state.getAgent("a")!.state, "open");
  assert.equal(next.state.getAgent("a")!.activity, "tool", "activity survives; FIFO replay updates it");
  assert.equal(next.state.getAgent("c")!.state, "open");
  assert.equal(next.state.getAgent("b")!.state, "stopped");
  assert.equal(next.state.getAgent("r")!.parentAgentId, null);
  const statuses = Object.fromEntries(next.state.getMessages().map((message) => [message.toAgentId, message.status]));
  assert.deepEqual(statuses, { a: "accepted", b: "unknown" });
});

test("handoff releases every open descendant without closing or changing state", async () => {
  const { manager, runtimes, create } = tree();
  await create("a"); await create("b"); await create("c", "a");
  await manager.close("b");
  const handoffs = await manager.handoff("r");
  assert.deepEqual(handoffs.map((item) => item.agentId).sort(), ["a", "c"]);
  assert.deepEqual(JSON.parse(JSON.stringify(handoffs)), handoffs, "handoffs are plain data");
  for (const id of ["a", "c"]) { assert.equal(runtimes.get(id)!.closes, 0); assert.equal(manager.state.getAgent(id)!.state, "open"); }
  // Released runtimes are no longer owned: suspending this generation leaves them alone.
  manager.dispose();
  assert.equal(runtimes.get("a")!.closes, 0);
});

test("handoff is all or nothing", async () => {
  const { manager, runtimes, create } = tree();
  await create("a"); await create("b");
  runtimes.get("b")!.detachable = false;
  await assert.rejects(manager.handoff("r"), /HANDOFF_UNAVAILABLE/);
  assert.equal(runtimes.get("a")!.detaches, 0, "nothing was released");
  // A runtime that has detach but cannot use it now (a pipe-backed child) is refused in the preflight too.
  runtimes.get("b")!.detachable = true;
  Object.assign(runtimes.get("b")!, { canDetach: () => false });
  await assert.rejects(manager.handoff("r"), /HANDOFF_UNAVAILABLE/);
  assert.equal(runtimes.get("a")!.detaches, 0);
  await manager.suspend("r");
  assert.equal(runtimes.get("a")!.closes, 1, "the fallback still stops the subtree");
});

test("adopt registers an attached runtime, and a failed attach stops the Agent", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.handoff("r");
  const adoptedRuntimes = new Map<string, HandoffRuntime>();
  const next = new AgentManager(port, { create(agent) { const runtime = new HandoffRuntime(); adoptedRuntimes.set(agent.agentId, runtime); return runtime; } }, undefined, undefined, undefined, { liveAgentIds: new Set(["a", "b"]) });
  await next.adopt("a", async () => observation());
  await assert.rejects(next.adopt("b", async () => { throw new Error("PI_SUBAGENT_CHILD_DISCONNECTED"); }), /CHILD_DISCONNECTED/);
  assert.equal(next.state.getAgent("a")!.state, "open");
  assert.equal(next.state.getAgent("b")!.state, "stopped");
  assert.equal(adoptedRuntimes.get("b")!.closes, 1);
  await next.suspend("r");
  assert.equal(adoptedRuntimes.get("a")!.closes, 1, "an adopted runtime is owned like a started one");
});

test("an untaken handoff deposit ends its children by identity and removes their FIFOs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-handoff-"));
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    const fifoIn = join(dir, "x.rpc-in"), fifoOut = join(dir, "x.rpc-out");
    writeFileSync(fifoIn, ""); writeFileSync(fifoOut, "");
    const identity = getProcessIdentity(sleeper.pid!)!;
    const exited = new Promise<NodeJS.Signals | null>((resolve) => sleeper.once("exit", (_code, signal) => resolve(signal)));
    depositReloadHandoff({ rootSessionId: "untaken", bridgePath: "/b", agents: [{ agentId: "x", connectionId: "c", secret: "s", rpc: { pid: sleeper.pid!, processIdentity: identity, fifoIn, fifoOut, stdoutRemainder: "" } }] }, 50);
    assert.equal(await exited, "SIGTERM");
    assert.equal(existsSync(fifoIn), false);
    assert.equal(takeReloadHandoff("untaken"), undefined);
    // A taken deposit cancels the fallback; a mismatched identity is never signalled.
    depositReloadHandoff({ rootSessionId: "taken", bridgePath: "/b", agents: [{ agentId: "y", connectionId: "c", secret: "s", rpc: { pid: process.pid, processIdentity: "not-this-process", fifoIn: join(dir, "y.in"), fifoOut: join(dir, "y.out"), stdoutRemainder: "" } }] }, 50);
    const taken = takeReloadHandoff("taken");
    assert.equal(taken?.agents[0]?.agentId, "y");
    assert.equal(takeReloadHandoff("taken"), undefined, "a deposit is taken once");
    await sleep(100);
  } finally { if (sleeper.exitCode === null && !sleeper.killed) sleeper.kill("SIGKILL"); await rm(dir, { recursive: true, force: true }); }
});

class FakeRpc implements AgentRpc {
  readonly pid = 4242;
  exited = false;
  detached = false;
  listeners = new Set<(event: RpcEvent) => void>();
  constructor(private readonly agent: AgentRecord, private readonly stateDelayMs = 0) {}
  async request(command: { type: string }): Promise<RpcResponse> {
    // A real child answers get_state only after its extension connected the bridge.
    if (command.type === "get_state") await sleep(this.stateDelayMs);
    if (command.type === "get_state") return { type: "response", command: "get_state", success: true, data: { sessionName: childSessionName(this.agent.name), sessionFile: this.agent.childSessionFile, model: this.agent.model, thinkingLevel: "high" } };
    if (command.type === "get_commands") return { type: "response", command: "get_commands", success: true, data: { commands: [{ name: CHILD_RELOAD_COMMAND }] } };
    if (command.type === "prompt") return { type: "response", command: "prompt", success: true, data: { disposition: "handled" } };
    return { type: "response", command: command.type, success: true };
  }
  onEvent(listener: (event: RpcEvent) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event: RpcEvent) { for (const listener of this.listeners) listener(event); }
  async close() { this.exited = true; return { code: 0, signal: null }; }
  async detach() { this.detached = true; return rpcRecord(this.pid); }
}

test("runtime detach and attach carry the connection, unread messages and a split turn error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-runtime-handoff-"));
  const oldBridge = new BridgeServer({ path: join(dir, "old.sock") });
  const newBridge = new BridgeServer({ path: join(dir, "new.sock") });
  const agent: AgentRecord = { agentId: "child", name: "Child", parentAgentId: "root", rootSessionId: "root", childSessionFile: join(dir, "child.jsonl"), cwd: dir, model: { provider: "p", id: "m" }, thinkingLevel: "high", state: "open", activity: "idle", createdAt: "t", updatedAt: "t" };
  const first = new FakeRpc(agent, 200), second = new FakeRpc(agent);
  let secret = "", connectionId = "";
  const oldRuntime = new NativeProcessRuntime({ piCommand: "pi", childExtensionPath: join(dir, "child-extension.ts"), bridge: oldBridge, parentPid: process.pid, parentIdentity: "p", controlTimeoutMs: 2_000,
    spawnRpc: (options) => { secret = options.env!.PI_SUBAGENT_BRIDGE_SECRET!; connectionId = options.env!.PI_SUBAGENT_CONNECTION_ID!; return first; } });
  let client: BridgeClient | undefined;
  try {
    await oldBridge.listen();
    const starting = oldRuntime.start({ ...agent, state: "starting" });
    await sleep(20);
    client = new BridgeClient(oldBridge.path, agent.agentId, secret, connectionId);
    await client.connect();
    await starting;
    first.emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "error", errorMessage: "provider down" }] });
    const handoff = await oldRuntime.detach(agent);
    assert.equal(first.detached, true);
    assert.equal(handoff.connectionId, connectionId);
    assert.equal(handoff.secret, secret);
    assert.equal(handoff.pendingTurnError, "provider down");
    assert.deepEqual(JSON.parse(JSON.stringify(handoff)), handoff);
    assert.equal((await oldRuntime.close(agent)).exited, true);
    assert.equal(first.exited, false, "a detached runtime never closes the process");
    client.close();

    newBridge.restoreAgentConnection(agent.agentId, handoff.connectionId, handoff.secret);
    const events: RuntimeLifecycleEvent[] = [];
    const newRuntime = new NativeProcessRuntime({ piCommand: "pi", childExtensionPath: "unused", bridge: newBridge, parentPid: process.pid, parentIdentity: "p", attachRpc: () => second });
    newRuntime.onLifecycleEvent((event) => events.push(event));
    const attached = await newRuntime.attach(agent, handoff, ["m-unread"]);
    assert.equal(attached.pid, 4242);
    assert.equal(attached.connectionId, connectionId);
    second.emit({ type: "agent_settled" });
    assert.deepEqual(events.map((event) => event.type), ["settled", "turn_error"]);
    assert.equal((events[1] as { error: string }).error, "provider down");
    // The child reconnects with its original credentials; a read confirmation for an old message counts.
    await newBridge.listen();
    client = new BridgeClient(newBridge.path, agent.agentId, handoff.secret, handoff.connectionId);
    await client.connect();
    client.send({ type: "delivered", messageId: "m-unread", agentId: agent.agentId, observedAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 100 && !events.some((event) => event.type === "delivered"); attempt++) await sleep(10);
    assert.equal((events.find((event) => event.type === "delivered") as { messageId: string } | undefined)?.messageId, "m-unread");
    await newRuntime.requestReload(agent);
  } finally { client?.close(); await oldBridge.close(); await newBridge.close(); await rm(dir, { recursive: true, force: true }); }
});

test("stale FIFO cleanup keeps only the handed-over children's FIFOs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-fifo-dir-"));
  try {
    for (const name of ["kept.rpc-in", "kept.rpc-out", "stale.rpc-in", "stale.rpc-out", "other.log"]) writeFileSync(join(dir, name), "");
    removeStaleFifos(dir, [{ agentId: "k", connectionId: "c", secret: "s", rpc: { pid: 1, processIdentity: "i", fifoIn: join(dir, "kept.rpc-in"), fifoOut: join(dir, "kept.rpc-out"), stdoutRemainder: "" } }]);
    assert.deepEqual(["kept.rpc-in", "kept.rpc-out", "other.log", "stale.rpc-in", "stale.rpc-out"].filter((name) => existsSync(join(dir, name))), ["kept.rpc-in", "kept.rpc-out", "other.log"]);
    removeStaleFifos(join(dir, "missing"), []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a child's failed reload and a child without the reload command become runtime faults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-reload-fault-"));
  const bridge = new BridgeServer({ path: join(dir, "b.sock") });
  const agent: AgentRecord = { agentId: "child", name: "Child", parentAgentId: "root", rootSessionId: "root", childSessionFile: join(dir, "child.jsonl"), cwd: dir, model: { provider: "p", id: "m" }, thinkingLevel: "high", state: "open", activity: "idle", createdAt: "t", updatedAt: "t" };
  try {
    bridge.restoreAgentConnection(agent.agentId, "conn", "secret");
    const rpc = new FakeRpc(agent);
    const runtime = new NativeProcessRuntime({ piCommand: "pi", childExtensionPath: "unused", bridge, parentPid: process.pid, parentIdentity: "p", attachRpc: () => rpc });
    const faults: string[] = [];
    runtime.onLifecycleEvent((event) => { if (event.type === "runtime_fault") faults.push(event.fault.code); });
    await runtime.attach(agent, { agentId: agent.agentId, connectionId: "conn", secret: "secret", rpc: rpcRecord() }, []);
    rpc.emit({ type: "extension_ui_request", id: "n1", method: "notify", message: `${CHILD_RELOAD_FAILED_PREFIX} parent did not acknowledge the reload`, notifyType: "error" });
    rpc.emit({ type: "extension_ui_request", id: "n2", method: "notify", message: "an ordinary notice" });
    assert.deepEqual(faults, ["PI_SUBAGENT_RELOAD_FAILED"]);
    rpc.request = async (command) => ({ type: "response", command: command.type, success: true, data: { commands: [] } });
    await assert.rejects(runtime.requestReload(agent), /PI_SUBAGENT_RELOAD_UNSUPPORTED/);
    assert.deepEqual(faults, ["PI_SUBAGENT_RELOAD_FAILED", "PI_SUBAGENT_RELOAD_UNSUPPORTED"]);
  } finally { await bridge.close(); await rm(dir, { recursive: true, force: true }); }
});
