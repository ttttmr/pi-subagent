import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import type { AgentRecord } from "../src/core/types.ts";

test("native child RPC starts with verified state and closes through its extension", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-child-"));
  const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
  await bridge.listen();
  const agent: AgentRecord = {
    agentId: "child-test",
    name: "Idle native child",
    parentAgentId: "root-test",
    rootSessionId: "root-test",
    childSessionFile: join(dir, "child.jsonl"),
    cwd: process.cwd(),
    model: { provider: "openai-codex", id: "gpt-5.6-luna" },
    thinkingLevel: "high",
    state: "starting",
    activity: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const runtime = new NativeProcessRuntime({
    piCommand: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
    childExtensionPath: join(process.cwd(), "src/child-extension.ts"),
    bridge,
    parentPid: process.pid,
    parentIdentity: getProcessIdentity(process.pid)!,
    controlTimeoutMs: 10_000,
  });
  try {
    const observation = await runtime.start(agent);
    assert.equal(observation.sessionFile, agent.childSessionFile);
    assert.ok(observation.connectionId);
    assert.equal(bridge.isAgentConnected(agent.agentId, observation.connectionId), true);
    assert.deepEqual(observation.model, agent.model);
    assert.equal(observation.thinkingLevel, "high");
    // start() also rejects a native session name mismatch before returning.
    const exit = await runtime.close(agent);
    assert.equal(exit.exited, true);
  } finally {
    await runtime.close(agent);
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a failed spawn releases its bridge launch reservation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-spawn-fail-"));
  const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
  await bridge.listen();
  const agent: AgentRecord = {
    agentId: "spawn-fail-child",
    name: "Never spawned",
    parentAgentId: "root-test",
    rootSessionId: "root-test",
    childSessionFile: join(dir, "child.jsonl"),
    cwd: process.cwd(),
    state: "starting",
    activity: "idle",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  let secret = "";
  let connectionId = "";
  const runtime = new NativeProcessRuntime({
    piCommand: "unused",
    childExtensionPath: "unused",
    bridge,
    parentPid: process.pid,
    parentIdentity: getProcessIdentity(process.pid)!,
    spawnRpc: (options) => { secret = options.env!.PI_SUBAGENT_BRIDGE_SECRET!; connectionId = options.env!.PI_SUBAGENT_CONNECTION_ID!; throw new Error("PI_SUBAGENT_SPAWN_FAILED"); },
  });
  try {
    await assert.rejects(runtime.start(agent), /PI_SUBAGENT_SPAWN_FAILED/);
    await runtime.close(agent);
    // The released generation must no longer authenticate; otherwise the reservation leaked.
    const late = new BridgeClient(bridge.path, agent.agentId, secret, connectionId);
    try { await assert.rejects(late.connect(1_000), /BRIDGE_AUTH_FAILED/); }
    finally { late.close(); }
  } finally {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
