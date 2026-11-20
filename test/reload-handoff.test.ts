import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentManager } from "../src/core/manager.ts";
import { MessageBox } from "../src/core/message-box.ts";
import childExtension from "../src/child-extension.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { depositReloadHandoff, removeStaleFifos, takeReloadHandoff, terminateHandedOffChildren } from "../src/native/reload-handoff.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { childSessionName } from "../src/tool-contract.ts";
import { CHILD_RELOAD_COMMAND, CHILD_RELOAD_FAILED_PREFIX } from "../src/core/types.ts";
import { NativeProcessRuntime, type AgentRpc } from "../src/rpc/agent-runtime.ts";
import type { RpcEvent, RpcHandoffRecord, RpcResponse } from "../src/rpc/client.ts";
import type { AgentRecord, AgentRuntime, AgentRuntimeHandoff, RuntimeLifecycleEvent, RuntimeObservation } from "../src/core/types.ts";

/** A real FIFO (0600). */
const mkfifo = (path: string) => execFileSync("mkfifo", ["-m", "600", path]);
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

/** A fallback owner whose close reports `exited` (whether ending the process could be confirmed). */
function owner(exited: boolean, closes?: { count: number }): AgentRuntime {
  const runtime = new HandoffRuntime();
  runtime.close = async () => { if (closes) closes.count++; return { exited, observedAt: "t" }; };
  return runtime;
}

test("restore keeps handed-off children open with their unread messages; others are downgraded", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b"); await create("c", "a");
  manager.state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "for a" });
  manager.state.acceptMessage({ fromAgentId: "r", toAgentId: "b", text: "for b" });
  manager.state.markActivity("a", "tool", undefined, "bash");
  const next = new AgentManager(port, { create: () => new HandoffRuntime() }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "c", "r"]) } });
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
  const next = new AgentManager(port, { create(agent) { const runtime = new HandoffRuntime(); adoptedRuntimes.set(agent.agentId, runtime); return runtime; } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "b"]) } });
  await next.adopt("a", async () => observation(), () => assert.fail("the fallback owner is only for a runtime that could not be created"));
  await assert.rejects(next.adopt("b", async () => { throw new Error("PI_SUBAGENT_CHILD_DISCONNECTED"); }, () => owner(true)), /CHILD_DISCONNECTED/);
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
    mkfifo(fifoIn); mkfifo(fifoOut);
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
    for (const name of ["kept.rpc-in", "kept.rpc-out", "stale.rpc-in", "stale.rpc-out"]) mkfifo(join(dir, name));
    // Named like a FIFO but a regular file: never deleted by FIFO cleanup.
    writeFileSync(join(dir, "fake.rpc-in"), "");
    writeFileSync(join(dir, "other.log"), "");
    removeStaleFifos(dir, [{ agentId: "k", connectionId: "c", secret: "s", rpc: { pid: 1, processIdentity: "i", fifoIn: join(dir, "kept.rpc-in"), fifoOut: join(dir, "kept.rpc-out"), stdoutRemainder: "" } }]);
    assert.deepEqual(["fake.rpc-in", "kept.rpc-in", "kept.rpc-out", "other.log", "stale.rpc-in", "stale.rpc-out"].filter((name) => existsSync(join(dir, name))), ["fake.rpc-in", "kept.rpc-in", "kept.rpc-out", "other.log"]);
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

test("a child mid-adoption is not handed over again, and an unconfirmed close after a failed attach leaves it unknown", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.handoff("r");
  const closes: Array<{ exited: boolean }> = [];
  const next = new AgentManager(port, { create() {
    const runtime = new HandoffRuntime();
    runtime.close = async () => { const result = { exited: closes.length === 0 ? true : false, observedAt: "t" }; closes.push(result); return result; };
    return runtime;
  } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "b"]) } });
  let release!: () => void;
  const attached = new Promise<void>((resolve) => { release = resolve; });
  const adopting = next.adopt("a", async () => { await attached; return observation(); }, () => owner(true));
  await sleep(10);
  await assert.rejects(next.handoff("r"), /HANDOFF_UNAVAILABLE: a is changing state/);
  release();
  await adopting;
  // First failed attach: close confirmed -> stopped. Second: close unconfirmed -> unknown, never restartable.
  await assert.rejects(next.adopt("b", async () => { throw new Error("attach failed"); }, () => owner(true)));
  assert.equal(next.state.getAgent("b")!.state, "stopped");
  const third = new AgentManager(port, { create() { const runtime = new HandoffRuntime(); runtime.close = async () => ({ exited: false, observedAt: "t" }); return runtime; } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a"]) } });
  await assert.rejects(third.adopt("a", async () => { throw new Error("attach failed"); }, () => owner(true)));
  assert.equal(third.state.getAgent("a")!.state, "unknown");
});

test("restore keeps messages of a handed-over inbox accepted", async () => {
  const { manager, port, create } = tree();
  await create("a");
  const toRoot = manager.state.acceptMessage({ fromAgentId: "a", toAgentId: "r", text: "for root" });
  const other = manager.state.acceptMessage({ fromAgentId: "a", toAgentId: "r", text: "lost" });
  const next = new AgentManager(port, { create: () => new HandoffRuntime() }, undefined, undefined, undefined, { live: { messageIds: new Set([toRoot.messageId]) } });
  assert.equal(next.state.getMessages().find((message) => message.messageId === toRoot.messageId)!.status, "accepted");
  assert.equal(next.state.getMessages().find((message) => message.messageId === other.messageId)!.status, "unknown");
});

test("a message box hands over pending, paused and unconfirmed items, and a paused inbox stays paused", async () => {
  const injected: Array<{ details?: unknown }> = [];
  let idle = true;
  const box = new MessageBox((message) => { injected.push(message); }, { isIdle: () => idle, windowMs: 1_000 });
  const item = (id: string) => ({ message: { customType: "pi-subagent-message", content: id, display: false, details: { messageId: id } }, deliverAs: "followUp" as const });
  box.enqueue(item("m1"));
  box.flush(); // submitted, not yet confirmed
  idle = false;
  box.enqueue(item("m2"));
  box.pause();
  const handoff = box.takeForHandoff();
  assert.equal(box.sealed, true);
  assert.deepEqual(handoff.items.map((entry) => entry.message.content), ["m1", "m2"]);
  assert.equal(handoff.paused, true);
  idle = true;
  const next = new MessageBox((message) => { injected.push(message); }, { isIdle: () => idle });
  next.restore(JSON.parse(JSON.stringify(handoff)));
  await sleep(20);
  assert.equal(injected.length, 1, "nothing delivered while the inbox stays paused");
  next.beginRun();
  next.flush();
  assert.equal(injected.length, 2);
  const unpaused = new MessageBox((message) => { injected.push(message); }, { isIdle: () => true });
  unpaused.restore({ items: [item("m3")], paused: false });
  await sleep(20);
  assert.equal(injected.length, 3, "an inbox that was not paused is delivered right away");
});

test("a child's self-reload carries an accepted-but-unflushed inbound message to its next generation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-child-inbox-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const env = {
    PI_SUBAGENT_AGENT_ID: "kid", PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: "kid", PI_SUBAGENT_PARENT_PID: String(process.pid),
    PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!, PI_SUBAGENT_BRIDGE_PATH: server.path, PI_SUBAGENT_CONNECTION_ID: "kid-1",
    PI_SUBAGENT_BRIDGE_SECRET: server.authorizeAgentConnection("kid", "kid-1"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const generation = () => {
    const handlers = new Map<string, Handler[]>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const sent: Array<{ content: string; details?: Record<string, unknown> }> = [];
    childExtension({
      on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerTool() {}, registerMessageRenderer() {},
      registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
      getSessionName: () => "subagent: kid", setSessionName() {},
      sendMessage(message: { content: string; details?: Record<string, unknown> }) { sent.push(message); },
    } as unknown as ExtensionAPI);
    const fire = async (name: string, event: unknown, ctx: unknown) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
    return { commands, sent, fire };
  };
  const notices: string[] = [];
  const first = generation();
  let second: ReturnType<typeof generation> | undefined;
  const ctx = {
    isIdle: () => true, waitForIdle: async () => {}, abort() {}, shutdown() {},
    ui: { notify: (text: string) => notices.push(text), setStatus() {}, setWidget() {} },
    sessionManager: { getBranch: () => [], getSessionFile: () => join(dir, "kid.jsonl") },
    reload: async () => {
      await first.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
      second = generation();
      await second.fire("session_start", { type: "session_start", reason: "reload" }, ctx);
    },
  };
  const delivered: string[] = [];
  server.onMessage((message) => { if (message.type === "delivered") delivered.push(message.messageId); });
  try {
    await server.listen();
    await first.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
    const acked = new Promise<boolean>((resolve) => server.onMessage((message) => { if (message.type === "inbound_result") resolve(message.accepted); }));
    server.sendToAgent("kid", { type: "inbound_message", messageId: "m-1", fromAgentId: "r", toAgentId: "kid", text: "do it", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false });
    assert.equal(await acked, true, "accepted into the 200 ms coalescing window");
    await first.commands.get(CHILD_RELOAD_COMMAND)!.handler("", ctx);
    for (let attempt = 0; attempt < 100 && !second?.sent.length; attempt++) await sleep(10);
    assert.deepEqual(notices, []);
    assert.equal(first.sent.length, 0);
    assert.equal(second?.sent.length, 1, "the next generation injected the message");
    assert.match(second!.sent[0]!.content, /do it/);
    // Pi committing it confirms the read through the next generation's link.
    await second!.fire("message_end", { type: "message_end", message: { role: "custom", ...second!.sent[0] } }, ctx);
    for (let attempt = 0; attempt < 100 && !delivered.length; attempt++) await sleep(10);
    assert.deepEqual(delivered, ["m-1"]);
  } finally {
    await (second ?? first).fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx).catch(() => {});
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("a close queued behind a failed adoption never reports a live process closed", async () => {
  const { manager, port, create } = tree();
  await create("a");
  await manager.handoff("r");
  let closes = 0;
  const next = new AgentManager(port, { create() { const runtime = new HandoffRuntime(); runtime.close = async () => { closes++; return { exited: false, observedAt: "t" }; }; return runtime; } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a"]) } });
  let fail!: () => void;
  const gate = new Promise<void>((resolve) => { fail = resolve; });
  const adopting = next.adopt("a", async () => { await gate; throw new Error("attach failed"); }, () => owner(true));
  await sleep(5);
  const closing = next.close("a");
  fail();
  await assert.rejects(adopting, /attach failed/);
  await assert.rejects(closing, /CLOSE_NOT_CONFIRMED/);
  assert.equal(next.state.getAgent("a")!.state, "unknown");
  assert.equal(closes, 2, "the queued close retried through the retained runtime");
  await assert.rejects(next.resume("a"), /STOP_NOT_CONFIRMED|CLOSE_NOT_CONFIRMED|unknown/i);
});

test("a runtime that cannot be built ends the handed process; an unconfirmed end leaves the Agent unknown", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.handoff("r");
  const next = new AgentManager(port, { create() { throw new Error("PI_SUBAGENT_PARENT_UNAVAILABLE"); } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "b"]) } });
  await assert.rejects(next.adopt("a", async () => observation(), () => owner(true)), /PARENT_UNAVAILABLE/);
  await assert.rejects(next.adopt("b", async () => observation(), () => owner(false)), /PARENT_UNAVAILABLE/);
  assert.equal(next.state.getAgent("a")!.state, "stopped");
  assert.equal(next.state.getAgent("b")!.state, "unknown");
});

test("handoff releases descendants before their parents, so a late child event still reaches its parent", async () => {
  const { manager, runtimes, create } = tree();
  await create("a"); await create("b", "a");
  const order: string[] = [];
  const delivered: string[] = [];
  const a = runtimes.get("a")!, b = runtimes.get("b")!;
  Object.assign(a, { deliverTurnError: (receipt: { childAgentId: string }) => delivered.push(receipt.childAgentId) });
  let emitB: ((event: RuntimeLifecycleEvent) => void) | undefined;
  b.onLifecycleEvent = (listener) => { emitB = listener; return () => {}; };
  manager.setRuntime("b", b); // re-register so the manager listens through the captured emitter
  for (const [id, runtime] of [["a", a], ["b", b]] as const) {
    Object.defineProperty(runtime, "detach", { get: () => async (agent: AgentRecord) => {
      order.push(id);
      // b's RPC client decodes one more event while it flushes.
      if (id === "b") emitB?.({ type: "turn_error", error: "late model error", observation: observation() });
      return { agentId: agent.agentId, connectionId: `${id}-c`, secret: "s", rpc: rpcRecord() };
    } });
  }
  await manager.handoff("r");
  assert.deepEqual(order, ["b", "a"]);
  assert.deepEqual(delivered, ["b"], "the parent still owned by this generation was notified");
});

test("process exit is confirmed only on evidence, never by a failed identity lookup", { skip: process.platform === "linux" ? "identity comes from /proc on Linux" : false }, async () => {
  const { isProcessGone, getProcessIdentity: identityOf } = await import("../src/lifecycle/process-identity.ts");
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    const identity = identityOf(sleeper.pid!)!;
    assert.equal(isProcessGone(sleeper.pid!, "some other start time"), true, "a readable, different identity is evidence");
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent"; // ps cannot run: identity is unknown, not different
    try {
      assert.equal(identityOf(sleeper.pid!), undefined);
      assert.equal(isProcessGone(sleeper.pid!, identity), false);
      const { terminateAndConfirm } = await import("../src/native/reload-handoff.ts");
      assert.equal(await terminateAndConfirm({ pid: sleeper.pid!, processIdentity: identity }, 200), false);
    } finally { process.env.PATH = path; }
    sleeper.kill("SIGKILL");
    await new Promise((resolve) => sleeper.once("exit", resolve));
    assert.equal(isProcessGone(sleeper.pid!, identity), true, "a missing PID is evidence");
  } finally { if (sleeper.exitCode === null) sleeper.kill("SIGKILL"); }
});

test("ending a handed child never deletes through a directory that is no longer private", async () => {
  const { chmodSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-unsafe-fifo-"));
  try {
    const fifoIn = join(dir, "y.rpc-in"), fifoOut = join(dir, "y.rpc-out");
    mkfifo(fifoIn); mkfifo(fifoOut);
    chmodSync(dir, 0o755); // replaced or loosened since the FIFOs were made
    terminateHandedOffChildren([{ agentId: "y", connectionId: "c", secret: "s", rpc: { pid: 2 ** 22 + 12_345, processIdentity: "gone", fifoIn, fifoOut, stdoutRemainder: "" } }]);
    assert.equal(existsSync(fifoIn), true);
    assert.equal(existsSync(fifoOut), true);
    chmodSync(dir, 0o700);
    terminateHandedOffChildren([{ agentId: "y", connectionId: "c", secret: "s", rpc: { pid: 2 ** 22 + 12_345, processIdentity: "gone", fifoIn, fifoOut, stdoutRemainder: "" } }]);
    assert.equal(existsSync(fifoIn), false, "a private directory and a real FIFO: removed");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("no runtime could be built, ending it is unconfirmed, and a close arrives meanwhile: the Agent stays unknown", async () => {
  const { manager, port, create } = tree();
  await create("a");
  await manager.handoff("r");
  const next = new AgentManager(port, { create() { throw new Error("PI_SUBAGENT_PARENT_UNAVAILABLE"); } }, undefined, undefined, undefined, { live: { agentIds: new Set(["a"]) } });
  let closes = 0;
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const fallback = new HandoffRuntime();
  fallback.close = async () => { closes++; if (closes === 1) await slow; return { exited: false, observedAt: "t" }; };
  const adopting = next.adopt("a", async () => observation(), () => fallback);
  await sleep(5);
  const closing = next.close("a");
  release();
  await assert.rejects(adopting, /PARENT_UNAVAILABLE/);
  await assert.rejects(closing, /CLOSE_NOT_CONFIRMED/);
  assert.equal(next.state.getAgent("a")!.state, "unknown");
  assert.equal(closes, 2, "the queued close retried through the retained fallback owner");
});

test("a child that can only be ended stays open until that is confirmed: stopped on evidence, unknown otherwise", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.handoff("r");
  const next = new AgentManager(port, { create: () => assert.fail("no transport runtime for a child that can only be ended") }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "b"]) } });
  assert.equal(next.state.getAgent("a")!.state, "open", "not wakeable as stopped while the old process may still run");
  const results = await next.adoptTree([{ agentId: "a", fallback: () => owner(true) }, { agentId: "b", fallback: () => owner(false) }]);
  assert.ok(results.every((result) => result.runtime === undefined && result.error));
  assert.equal(next.state.getAgent("a")!.state, "stopped");
  assert.equal(next.state.getAgent("b")!.state, "unknown");
  await assert.rejects(next.resume("b"));
});

test("adoption registers every runtime before any attach, so a child's replayed event reaches a parent listed later", async () => {
  const { manager, port, create } = tree();
  await create("parent"); await create("kid", "parent");
  const handoffs = await manager.handoff("r");
  assert.deepEqual(handoffs.map((item) => item.agentId), ["kid", "parent"], "the old generation releases deepest first");
  const delivered: string[] = [];
  const listeners = new Map<string, (event: RuntimeLifecycleEvent) => void>();
  const next = new AgentManager(port, { create(agent) {
    const runtime = new HandoffRuntime();
    runtime.onLifecycleEvent = (listener) => { listeners.set(agent.agentId, listener); return () => {}; };
    Object.assign(runtime, { deliverTurnError: (receipt: { childAgentId: string }) => delivered.push(`${agent.agentId}<-${receipt.childAgentId}`) });
    return runtime;
  } }, undefined, undefined, undefined, { live: { agentIds: new Set(["kid", "parent"]) } });
  await next.adoptTree(handoffs.map((item) => ({
    agentId: item.agentId,
    // The kid's FIFO replays a settled turn that ended in a model error while it attaches.
    attach: async () => { if (item.agentId === "kid") listeners.get("kid")!({ type: "turn_error", error: "replayed model error", observation: observation() }); return observation(); },
    fallback: () => owner(true),
  })));
  assert.deepEqual(delivered, ["parent<-kid"]);
});

test("a handoff that fails halfway takes the released children back, so the ordinary stop owns every process", async () => {
  const { manager, runtimes, create } = tree();
  await create("parent"); await create("kid", "parent");
  Object.defineProperty(runtimes.get("parent")!, "detach", { get: () => async () => { throw new Error("RPC_DETACH_FLUSH_FAILED"); } });
  const reclaimed: string[] = [];
  const kidCloses = { count: 0 };
  await assert.rejects(manager.handoff("r", (item) => ({
    agentId: item.agentId,
    attach: async () => { reclaimed.push(item.agentId); return observation(); },
    fallback: () => owner(false, kidCloses),
  })), /HANDOFF_FAILED/);
  assert.deepEqual(reclaimed, ["kid"]);
  // The reclaimed runtime is the factory's (closes are counted on it); suspend closes it and confirms.
  const kidRuntime = runtimes.get("kid")!;
  kidRuntime.close = async () => { kidCloses.count++; return { exited: false, observedAt: "t" }; };
  await manager.suspend("r").catch(() => {});
  assert.equal(kidCloses.count, 1, "the released child was closed by its owner, not signalled blind");
  assert.equal(manager.state.getAgent("kid")!.state, "unknown", "an unconfirmed exit is never recorded as stopped");
});

/** A NativeProcessRuntime started over a FakeRpc, its child linked by a real BridgeClient. */
async function startedRuntime(dir: string, bridge: BridgeServer, options: { controlTimeoutMs?: number } = {}) {
  const agent: AgentRecord = { agentId: "kid", name: "Kid", parentAgentId: "root", rootSessionId: "root", childSessionFile: join(dir, "kid.jsonl"), cwd: dir, model: { provider: "p", id: "m" }, thinkingLevel: "high", state: "open", activity: "idle", createdAt: "t", updatedAt: "t" };
  const rpc = new FakeRpc(agent, 100);
  let secret = "", connectionId = "";
  const runtime = new NativeProcessRuntime({ piCommand: "pi", childExtensionPath: join(dir, "x.ts"), bridge, parentPid: process.pid, parentIdentity: "p", controlTimeoutMs: options.controlTimeoutMs ?? 2_000,
    spawnRpc: (spawn) => { secret = spawn.env!.PI_SUBAGENT_BRIDGE_SECRET!; connectionId = spawn.env!.PI_SUBAGENT_CONNECTION_ID!; return rpc; } });
  const starting = runtime.start({ ...agent, state: "starting" });
  await sleep(20);
  const client = new BridgeClient(bridge.path, agent.agentId, secret, connectionId);
  await client.connect();
  await starting;
  return { agent, rpc, runtime, client, secret, connectionId };
}

test("a read that arrives after the queue ack timed out still upgrades the message in the next generation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-late-read-"));
  const oldBridge = new BridgeServer({ path: join(dir, "old.sock") });
  const newBridge = new BridgeServer({ path: join(dir, "new.sock") });
  let fresh: BridgeClient | undefined;
  try {
    await oldBridge.listen();
    const { agent, runtime, client, secret, connectionId } = await startedRuntime(dir, oldBridge, { controlTimeoutMs: 100 });
    // The child never acknowledges (its own reload holds the frame): the send times out, kept as tracked.
    const sent = await runtime.send(agent, { messageId: "m-late", fromAgentId: "root", toAgentId: agent.agentId, text: "late", delivery: "followUp", status: "accepted", createdAt: "t", updatedAt: "t", expectsReply: false } as never);
    assert.match(sent.error ?? "", /INBOUND_ACK_TIMEOUT/);
    const handoff = await runtime.detach(agent);
    assert.deepEqual(handoff.awaitingRead, ["m-late"]);
    client.close();
    newBridge.restoreAgentConnection(agent.agentId, connectionId, secret);
    const events: RuntimeLifecycleEvent[] = [];
    const next = new NativeProcessRuntime({ piCommand: "pi", childExtensionPath: "unused", bridge: newBridge, parentPid: process.pid, parentIdentity: "p", attachRpc: () => new FakeRpc(agent) });
    next.onLifecycleEvent((event) => events.push(event));
    await next.attach(agent, handoff, []); // the message is unknown, not accepted, in the record
    await newBridge.listen();
    fresh = new BridgeClient(newBridge.path, agent.agentId, secret, connectionId);
    await fresh.connect();
    fresh.send({ type: "delivered", messageId: "m-late", agentId: agent.agentId, observedAt: new Date().toISOString() });
    for (let attempt = 0; attempt < 100 && !events.some((event) => event.type === "delivered"); attempt++) await sleep(10);
    assert.equal((events.find((event) => event.type === "delivered") as { messageId?: string } | undefined)?.messageId, "m-late");
  } finally { fresh?.close(); await oldBridge.close(); await newBridge.close(); await rm(dir, { recursive: true, force: true }); }
});

test("close reaches a connected child whose frames are held, as a control frame", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-held-close-"));
  const bridge = new BridgeServer({ path: join(dir, "b.sock") });
  try {
    await bridge.listen();
    const { agent, runtime, client } = await startedRuntime(dir, bridge);
    const received: string[] = [];
    client.onMessage((message) => received.push(message.type));
    assert.equal(await client.beginSelfReload(), true); // the parent now holds frames for this child
    bridge.sendToAgent(agent.agentId, { type: "turn_error", toAgentId: agent.agentId, childAgentId: "x", error: "held", observedAt: "t" });
    await runtime.close(agent);
    for (let attempt = 0; attempt < 100 && !received.includes("close_request"); attempt++) await sleep(10);
    assert.deepEqual(received, ["close_request"], "the close arrived; held business frames did not");
    client.close();
  } finally { await bridge.close(); await rm(dir, { recursive: true, force: true }); }
});

test("an adoption that fails on a record that is not open converges on the exit evidence", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.close("a");
  manager.state.markCloseUnconfirmed("b");
  const closes = { count: 0 };
  const next = new AgentManager(port, { create: () => new HandoffRuntime() });
  const results = await next.adoptTree([{ agentId: "a", fallback: () => owner(false, closes) }, { agentId: "b", fallback: () => owner(true) }]);
  assert.ok(results.every((result) => result.error));
  assert.equal(next.state.getAgent("a")!.state, "unknown", "a closed record whose process may live is not reopenable");
  await assert.rejects(next.resume("a"));
  await next.suspend("r").catch(() => {});
  assert.equal(closes.count, 2, "its owner stayed registered and was closed again");
  assert.equal(next.state.getAgent("b")!.state, "stopped", "a confirmed exit settles an unknown record");
});

test("adoptTree prepares a batch completely or not at all", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  await manager.handoff("r");
  const closes = { count: 0 };
  const next = new AgentManager(port, { create: () => new HandoffRuntime() }, undefined, undefined, undefined, { live: { agentIds: new Set(["a", "b"]) } });
  await assert.rejects(next.adoptTree([{ agentId: "a", fallback: () => owner(true, closes) }, { agentId: "missing", fallback: () => owner(true) }, { agentId: "b", fallback: () => owner(true) }]), /AGENT_NOT_FOUND/);
  await next.suspend("r").catch(() => {});
  assert.equal(closes.count, 0, "nothing was registered for a");
});

test("a tree shutdown starts no process any more, even one created while it stops another", async () => {
  const { manager, runtimes, create } = tree();
  await create("a"); await create("c", "a");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const c = runtimes.get("c")!;
  c.close = async () => { await gate; return { exited: true, observedAt: "t" }; };
  const stopping = manager.shutdownTree("r");
  await sleep(5);
  // The create waits for its parent's stop, which waits for c: collect its outcome, then let c finish.
  const late = create("late", "a").then(() => "created", (error: Error) => error.message);
  release();
  await stopping;
  assert.match(await late, /ROOT_SHUTTING_DOWN/);
  for (const id of ["a", "c"]) assert.notEqual(manager.state.getAgent(id)?.state, "open", id);
  assert.ok(["stopped", undefined].includes(manager.state.getAgent("late")?.state), "a child that never started is not left starting");
});

test("a tree shutdown waits for a close already in progress and reports what it could not confirm", async () => {
  const { manager, runtimes, create } = tree();
  await create("kid");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const kid = runtimes.get("kid")!;
  kid.close = async () => { await gate; return { exited: false, observedAt: "t" }; };
  Object.assign(kid, { pendingExit: () => ({ pid: 777, processIdentity: "kid-identity" }) });
  const closing = manager.close("kid").then(() => "closed", (error: Error) => error.message);
  await sleep(5);
  let returned = false;
  const stopping = manager.shutdownTree("r").then(() => { returned = true; });
  await sleep(30);
  assert.equal(returned, false, "not done while the close has confirmed nothing");
  release();
  await stopping;
  assert.match(await closing, /CLOSE_NOT_CONFIRMED/);
  assert.equal(manager.state.getAgent("kid")!.state, "unknown");
  assert.deepEqual(manager.unresolvedExits("r"), [{ agentId: "kid", pid: 777, processIdentity: "kid-identity" }]);
});

test("a late retain never rolls back a newer deposit, and a replaced deposit spares processes the winner refers to", async () => {
  const { retainReloadHandoff } = await import("../src/native/reload-handoff.ts");
  const shared = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const onlyOld = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const alive = (child: typeof shared) => child.exitCode === null && child.signalCode === null;
  const item = (agentId: string, child: typeof shared) => ({ agentId, connectionId: "c", secret: "s", rpc: { pid: child.pid!, processIdentity: getProcessIdentity(child.pid!)!, fifoIn: "", fifoOut: "", stdoutRemainder: "" } });
  const inbox = (text: string) => ({ items: [{ message: { customType: "pi-subagent-message", content: text, display: false, details: {} }, deliverAs: "followUp" as const }], paused: false });
  try {
    // Retained A, then a newer deposit B that refers to the same process: that process is B's now.
    depositReloadHandoff({ rootSessionId: "race-1", bridgePath: "/b", agents: [item("a", shared), item("o", onlyOld)] }, 60_000);
    const a = takeReloadHandoff("race-1")!;
    retainReloadHandoff(a);
    depositReloadHandoff({ rootSessionId: "race-1", bridgePath: "/b", agents: [item("a", shared)], rootInbox: inbox("new") }, 60_000);
    await sleep(200);
    assert.equal(alive(shared), true, "the winner's process is spared");
    assert.equal(alive(onlyOld), false, "only the loser's own process is ended");
    // A late retain of an older deposit does not replace the newer one.
    const b = takeReloadHandoff("race-1")!;
    depositReloadHandoff({ rootSessionId: "race-1", bridgePath: "/b", agents: [item("a", shared)], rootInbox: inbox("newest") }, 60_000);
    retainReloadHandoff(b);
    const winner = takeReloadHandoff("race-1", "startup") ?? takeReloadHandoff("race-1");
    assert.equal(winner?.rootInbox?.items[0]?.message.content, "newest");
    assert.equal(alive(shared), true);
  } finally { for (const child of [shared, onlyOld]) if (alive(child)) child.kill("SIGKILL"); }
});

test("restore keeps an Agent named in the pending-exit ledger unknown from the first moment", async () => {
  const { manager, port, create } = tree();
  await create("a"); await create("b");
  const next = new AgentManager(port, { create: () => new HandoffRuntime() }, undefined, undefined, undefined, { live: { unconfirmedAgentIds: new Set(["a"]) } });
  assert.equal(next.state.getAgent("a")!.state, "unknown");
  assert.equal(next.state.getAgent("b")!.state, "stopped");
});
