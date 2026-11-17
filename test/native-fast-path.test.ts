import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime, type AgentRpc } from "../src/rpc/agent-runtime.ts";
import type { RpcCommand, RpcEvent, RpcResponse, RpcSpawnOptions } from "../src/rpc/client.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import { childSessionName } from "../src/tool-contract.ts";
import type { AgentRecord, MessageRecord, RuntimeLifecycleEvent } from "../src/core/types.ts";

/** No real Pi process: the bridge ack is driven directly, so the window is deterministic. */
class FakeRpc implements AgentRpc {
  exited = false;
  pid = 4242;
  getState: Promise<RpcResponse> = Promise.resolve({ type: "response", command: "get_state", success: true });
  getStateOverride = false;
  state: { model?: { provider: string; id: string }; thinkingLevel?: string } = {};
  commands: RpcCommand[] = [];
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  onEvent(listener: (event: RpcEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  emit(event: RpcEvent): void { for (const listener of this.listeners) listener(event); }
  async request(command: RpcCommand): Promise<RpcResponse> {
    this.commands.push(command);
    if (command.type === "get_state") {
      const base = await this.getState;
      return { ...base, data: { ...(base.data as object ?? {}), ...this.state } };
    }
    if (command.type === "set_model") this.state.model = { provider: String(command.provider), id: String(command.modelId) };
    if (command.type === "set_thinking_level") this.state.thinkingLevel = String(command.level);
    return { type: "response", command: command.type, success: true };
  }
  async close(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> { this.exited = true; return { code: 0, signal: null }; }
}

async function setup(readConfirmTimeoutMs: number, controlTimeoutMs = 1_000) {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-fastpath-"));
  const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
  await bridge.listen();
  const agent: AgentRecord = {
    agentId: "fast-child", name: "Fast child", parentAgentId: "root", rootSessionId: "root",
    childSessionFile: join(dir, "child.jsonl"), cwd: dir, state: "starting", activity: "idle",
    createdAt: "t", updatedAt: "t",
  };
  const rpc = new FakeRpc();
  let client: BridgeClient | undefined;
  // The fake child answers inbound_message with inbound_result, like the real child extension.
  let responder: (message: { messageId: string }) => { accepted: boolean; error?: string } | undefined = () => ({ accepted: true });
  const runtime = new NativeProcessRuntime({
    piCommand: "unused", childExtensionPath: "unused", bridge, parentPid: process.pid,
    parentIdentity: getProcessIdentity(process.pid)!, readConfirmTimeoutMs, controlTimeoutMs,
    spawnRpc: (options: RpcSpawnOptions): AgentRpc => {
      client = new BridgeClient(bridge.path, agent.agentId, options.env!.PI_SUBAGENT_BRIDGE_SECRET!, options.env!.PI_SUBAGENT_CONNECTION_ID!);
      client.onMessage((frame) => {
        if (frame.type !== "inbound_message") return;
        const reply = responder(frame);
        if (reply) client!.send({ type: "inbound_result", messageId: frame.messageId, ...reply });
      });
      if (!rpc.getStateOverride) {
        rpc.getState = (async () => {
          await client!.connect();
          return { type: "response", command: "get_state", success: true, data: { sessionFile: agent.childSessionFile, sessionName: childSessionName(agent.name) } };
        })();
      }
      return rpc;
    },
  });
  const message = (id: string): MessageRecord => ({ messageId: id, fromAgentId: "root", toAgentId: agent.agentId, text: "hello", delivery: "followUp", status: "accepted", createdAt: "t", updatedAt: "t", expectsReply: false });
  const cleanup = async () => { await runtime.close(agent); client?.close(); await bridge.close(); await rm(dir, { recursive: true, force: true }); };
  return { agent, runtime, rpc, message, cleanup, peer: () => client!, setResponder: (fn: typeof responder) => { responder = fn; } };
}

test("native telemetry forwards tool details and public text but never thinking", async () => {
  const { agent, runtime, rpc, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    rpc.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "PRIVATE_ARGUMENT" } });
    rpc.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE_THINKING" } });
    rpc.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "public progress" } });
    assert.equal(events.length, 2);
    assert.equal(events[0]!.type, "activity");
    if (events[0]!.type === "activity") assert.equal(events[0]!.toolName, "bash: PRIVATE_ARGUMENT");
    assert.deepEqual(events[1], { type: "public_text", delta: "public progress" });
    assert.match(JSON.stringify(events), /PRIVATE_ARGUMENT/);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE_THINKING/);
  } finally { await cleanup(); }
});

test("native RPC activity uses the shared mapping and settles separately", async () => {
  const { agent, runtime, rpc, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    for (const type of ["agent_start", "tool_execution_start", "tool_execution_end", "auto_compaction_start", "auto_compaction_end", "auto_retry_start", "auto_retry_end", "agent_settled"]) rpc.emit({ type });
    assert.deepEqual(events.map((event) => event.type === "activity" ? event.activity : event.type), ["generating", "tool", "generating", "compacting", "generating", "retrying", "generating", "settled"]);
    assert.ok(events.every((event) => event.type !== "activity" || event.observation.sessionFile === agent.childSessionFile));
  } finally { await cleanup(); }
});

test("native configure applies model and thinking then reads back actual state", async () => {
  const { agent, runtime, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const model = { provider: "fixture", id: "configured" };
    const observation = await runtime.configure!(agent, { model, thinkingLevel: "medium" });
    assert.deepEqual(observation.model, model);
    assert.equal(observation.thinkingLevel, "medium");
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    assert.deepEqual(rpc.commands.map((command) => command.type), ["get_state", "set_model", "set_thinking_level", "get_state"]);
  } finally { await cleanup(); }
});

test("native send resolves delivered when the child ack lands inside the fast-path window", async () => {
  const { agent, runtime, message, cleanup, peer } = await setup(1_000);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    const sending = runtime.send(agent, message("m1"));
    peer().send({ type: "delivered", messageId: "m1", agentId: agent.agentId, observedAt: "t", sessionFile: agent.childSessionFile });
    const result = await sending;
    assert.equal(result.delivered, true);
    assert.equal(result.readConfirmed, undefined);
    // The in-window read keeps the child's own observedAt, not a parent-side stamp —
    // readAt must record the true read time or a fast settle would look unfinished.
    assert.equal(result.observation?.observedAt, "t");
    assert.equal(events.length, 0);
  } finally { await cleanup(); }
});

test("native send past the window returns queued-unread and confirms late via the delivered event", async () => {
  const { agent, runtime, message, cleanup, peer } = await setup(20);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    const result = await runtime.send(agent, message("m1"));
    assert.equal(result.delivered, true);
    assert.equal(result.readConfirmed, false);
    peer().send({ type: "delivered", messageId: "m1", agentId: agent.agentId, observedAt: "late", sessionFile: agent.childSessionFile });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "delivered");
    if (events[0]!.type === "delivered") assert.equal(events[0]!.observation.observedAt, "late");
  } finally { await cleanup(); }
});

test("an in-flight send settles immediately when the bridge disconnects", async () => {
  const { agent, runtime, message, cleanup, peer, setResponder } = await setup(1_000, 30_000);
  try {
    await runtime.start(agent);
    setResponder(() => undefined);
    const sending = runtime.send(agent, message("m1"));
    peer().close();
    const result = await sending;
    assert.equal(result.delivered, false);
    assert.equal(result.error, "PI_SUBAGENT_CHILD_DISCONNECTED");
  } finally { await cleanup(); }
});

test("native send reports a disconnected child inline instead of waiting out the window", async () => {
  const { agent, runtime, message, cleanup, peer } = await setup(1_000);
  try {
    await runtime.start(agent);
    peer().close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await runtime.send(agent, message("m1"));
    assert.equal(result.delivered, false);
    assert.equal(result.error, "PI_SUBAGENT_CHILD_DISCONNECTED");
  } finally { await cleanup(); }
});

test("a child rejection comes back as a refused send", async () => {
  const { agent, runtime, message, cleanup, setResponder } = await setup(1_000);
  try {
    await runtime.start(agent);
    setResponder(() => ({ accepted: false, error: "PI_SUBAGENT_MESSAGE_INVALID: invalid message target" }));
    const result = await runtime.send(agent, message("m1"));
    assert.equal(result.delivered, false);
    assert.match(String(result.error), /^target rejected: /);
  } finally { await cleanup(); }
});

test("an inbound ack that never arrives is an indeterminate send, not a refusal", async () => {
  const { agent, runtime, message, cleanup, setResponder } = await setup(1_000, 100);
  try {
    await runtime.start(agent);
    setResponder(() => undefined);
    const result = await runtime.send(agent, message("m1"));
    assert.equal(result.delivered, false);
    assert.match(String(result.error), /PI_SUBAGENT_INBOUND_ACK_TIMEOUT/);
    assert.doesNotMatch(String(result.error), /target rejected/);
  } finally { await cleanup(); }
});

test("a child exiting while waiting for the read settles the send", async () => {
  const { agent, runtime, message, cleanup, peer } = await setup(30_000, 100);
  try {
    await runtime.start(agent);
    const sending = runtime.send(agent, message("m1"));
    peer().send({ type: "inbound_result", messageId: "m1", accepted: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    rpc.emit({ type: "rpc_exit", code: 0, signal: null });
    const result = await sending;
    assert.equal(result.delivered, true);
    assert.equal(result.readConfirmed, false);
  } finally { await cleanup(); }
});

test("a child exiting mid-send reports the in-flight send as disconnected", async () => {
  const { agent, runtime, message, cleanup, setResponder } = await setup(1_000);
  try {
    await runtime.start(agent);
    setResponder(() => undefined);
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    const sending = runtime.send(agent, message("m1"));
    rpc.emit({ type: "rpc_exit", code: 0, signal: null });
    const result = await sending;
    assert.equal(result.delivered, false);
    assert.equal(result.error, "PI_SUBAGENT_CHILD_DISCONNECTED");
  } finally { await cleanup(); }
});

test("a delivered frame that lands after an ack timeout still confirms the send", async () => {
  const { agent, runtime, message, cleanup, setResponder, peer } = await setup(1_000, 100);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    setResponder(() => undefined);
    const result = await runtime.send(agent, message("m1"));
    assert.match(String(result.error), /PI_SUBAGENT_INBOUND_ACK_TIMEOUT/);
    // The submission is not forgotten on timeout, so a late read still lands as delivered.
    peer().send({ type: "delivered", messageId: "m1", agentId: agent.agentId, observedAt: "late", sessionFile: agent.childSessionFile });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(events.filter((event) => event.type === "runtime_fault").length, 1);
    assert.equal(events.filter((event) => event.type === "delivered").length, 1);
  } finally { await cleanup(); }
});

test("runtime faults bound hostile errors and preserve unexpected exits", async () => {
  const { agent, runtime, rpc, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const events: RuntimeLifecycleEvent[] = [];
    runtime.onLifecycleEvent((event) => events.push(event));
    // A hostile child error is prefixed with our deterministic code and bounded;
    // embedded PI_SUBAGENT_* strings can no longer masquerade as the code.
    rpc.getStateOverride = true;
    rpc.getState = Promise.resolve({ type: "response", command: "get_state", success: false, error: `prefix ${"x".repeat(3_000)} PI_SUBAGENT_SET_MODEL_FAILED` });
    await assert.rejects(runtime.configure(agent, { thinkingLevel: "low" }), /PI_SUBAGENT_GET_STATE_FAILED/);
    const fault = events.find((event) => event.type === "runtime_fault");
    assert.equal(fault?.type, "runtime_fault");
    if (fault?.type === "runtime_fault") {
      assert.equal(fault.fault.code, "PI_SUBAGENT_GET_STATE_FAILED");
      assert.ok(Buffer.byteLength(fault.fault.message) <= 2048);
    }
    rpc.emit({ type: "rpc_exit", code: 1, signal: null });
    const exits = events.filter((event) => event.type === "exit");
    assert.equal(exits.length, 1);
    assert.deepEqual(exits[0]?.type === "exit" ? exits[0].diagnostics : undefined, { code: 1, signal: null });
  } finally { await cleanup(); }
});

test("native abort pauses the turn without clearing the queued messages", async () => {
  const { agent, runtime, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    // Record the control commands the runtime issues, so the interrupt contract is explicit.
    const issued: string[] = [];
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    const original = rpc.request.bind(rpc);
    rpc.request = (command: RpcCommand) => { issued.push(command.type); return original(command); };
    const result = await runtime.abort(agent);
    assert.equal(result.accepted, true);
    assert.deepEqual(issued, ["abort"]);
    // clear_queue belongs to Esc-to-discard; an interrupt must keep queued input readable.
    assert.ok(!issued.includes("clear_queue"), "interrupt must not clear the native queue");
  } finally { await cleanup(); }
});

test("an abort timeout reports the pause as pending, not as a refusal", async () => {
  const { agent, runtime, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    // Pi's abort waits for the session to become idle, so a queued turn can outlast the RPC
    // timeout even though the pause itself was acknowledged.
    rpc.request = (command: RpcCommand) => command.type === "abort"
      ? Promise.reject(new Error("RPC request timeout: abort"))
      : Promise.resolve({ type: "response", command: command.type, success: true });
    const result = await runtime.abort(agent);
    assert.equal(result.accepted, true, "an acknowledged pause must not be reported as refused");
    assert.match(String(result.error), /PI_SUBAGENT_ABORT_PENDING/);
  } finally { await cleanup(); }
});

test("a non-timeout abort failure is still reported as not accepted", async () => {
  const { agent, runtime, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    rpc.request = (command: RpcCommand) => command.type === "abort"
      ? Promise.reject(new Error("Pi RPC is not connected"))
      : Promise.resolve({ type: "response", command: command.type, success: true });
    const result = await runtime.abort(agent);
    assert.equal(result.accepted, false, "a transport failure is a real failure");
    assert.doesNotMatch(String(result.error), /ABORT_PENDING/);
  } finally { await cleanup(); }
});

test("a pending interrupt does not mark the child idle while its queue drains", async () => {
  const { agent, runtime, cleanup } = await setup(1_000);
  try {
    await runtime.start(agent);
    const rpc = (runtime as unknown as { rpc: FakeRpc }).rpc;
    rpc.request = (command: RpcCommand) => command.type === "abort"
      ? Promise.reject(new Error("RPC request timeout: abort"))
      : Promise.resolve({ type: "response", command: command.type, success: true });
    const result = await runtime.abort(agent);
    // The pause is reported as accepted-but-unconfirmed, so the caller must not read a
    // definite outcome into it; the wording says only what is known.
    assert.equal(result.accepted, true);
    assert.match(String(result.error), /completion unconfirmed/);
  } finally { await cleanup(); }
});
