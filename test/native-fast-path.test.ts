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
  private readonly listeners = new Set<(event: RpcEvent) => void>();
  onEvent(listener: (event: RpcEvent) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  request(command: RpcCommand): Promise<RpcResponse> {
    if (command.type === "get_state") return this.getState;
    return Promise.resolve({ type: "response", command: command.type, success: true });
  }
  async close(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> { this.exited = true; return { code: 0, signal: null }; }
}

async function setup(readConfirmTimeoutMs: number) {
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
  const runtime = new NativeProcessRuntime({
    piCommand: "unused", childExtensionPath: "unused", bridge, parentPid: process.pid,
    parentIdentity: getProcessIdentity(process.pid)!, readConfirmTimeoutMs,
    spawnRpc: (options: RpcSpawnOptions): AgentRpc => {
      client = new BridgeClient(bridge.path, agent.agentId, options.env!.PI_SUBAGENT_BRIDGE_SECRET!, options.env!.PI_SUBAGENT_CONNECTION_ID!);
      rpc.getState = (async () => {
        await client!.connect();
        return { type: "response", command: "get_state", success: true, data: { sessionFile: agent.childSessionFile, sessionName: childSessionName(agent.name) } };
      })();
      return rpc;
    },
  });
  const message = (id: string): MessageRecord => ({ messageId: id, fromAgentId: "root", toAgentId: agent.agentId, text: "hello", delivery: "followUp", status: "accepted", createdAt: "t", updatedAt: "t" });
  const cleanup = async () => { await runtime.close(agent); client?.close(); await bridge.close(); await rm(dir, { recursive: true, force: true }); };
  return { agent, runtime, message, cleanup, peer: () => client! };
}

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
