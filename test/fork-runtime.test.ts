import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime, type AgentRpc } from "../src/rpc/agent-runtime.ts";
import { childSessionName } from "../src/tool-contract.ts";
import type { AgentRecord } from "../src/core/types.ts";

test("fork runtime authenticates the new identity without rewriting history on start or restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fork-runtime-"));
  const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
  await bridge.listen();
  const agent: AgentRecord = {
    agentId: "new-child", name: "Fork child", parentAgentId: "new-parent", rootSessionId: "new-root",
    childSessionFile: join(dir, "child.jsonl"), cwd: dir, state: "starting", activity: "idle",
    createdAt: "t", updatedAt: "t", fork: { agentId: "old-child", sessionFile: join(dir, "source.jsonl") },
  };
  const historicalSystem = { role: "system", content: "Your Agent ID: old-child\nParent Agent ID: old-parent", timestamp: 1 };
  const history = [
    { type: "session", version: 3, id: agent.agentId, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir },
    { type: "message", id: "system", parentId: null, message: historicalSystem },
    { type: "compaction", id: "compact", parentId: "system", summary: "Historical summary", firstKeptEntryId: "system", systemMessage: historicalSystem },
    { type: "custom_message", id: "identity", parentId: "compact", customType: "pi-subagent-identity", content: "Your Agent ID: new-child\nParent Agent ID: new-parent", display: false },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(agent.childSessionFile, history);
  let client: BridgeClient | undefined;
  const connections: string[] = [];
  const secrets: string[] = [];
  const runtime = new NativeProcessRuntime({
    piCommand: "unused", childExtensionPath: "unused", bridge, parentPid: process.pid, parentIdentity: "fixture",
    spawnRpc: (options): AgentRpc => {
      assert.equal(options.env!.PI_SUBAGENT_AGENT_ID, agent.agentId);
      assert.equal(options.env!.PI_SUBAGENT_PARENT_AGENT_ID, agent.parentAgentId);
      assert.equal(options.env!.PI_SUBAGENT_CHILD_SESSION, agent.childSessionFile);
      assert.equal(readFileSync(agent.childSessionFile, "utf8"), history);
      const promptFile = options.args[options.args.indexOf("--append-system-prompt") + 1]!;
      assert.doesNotMatch(readFileSync(promptFile, "utf8"), /Your Agent ID|Parent Agent ID|Root Session ID/);
      const connectionId = options.env!.PI_SUBAGENT_CONNECTION_ID!;
      const secret = options.env!.PI_SUBAGENT_BRIDGE_SECRET!;
      connections.push(connectionId);
      secrets.push(secret);
      client = new BridgeClient(bridge.path, agent.agentId, secret, connectionId);
      const connected = client.connect();
      let exited = false;
      return {
        get exited() { return exited; },
        onEvent: () => () => {},
        request: async () => {
          await connected;
          return { type: "response", command: "get_state", success: true, data: { sessionFile: agent.childSessionFile, sessionName: childSessionName(agent.name) } };
        },
        async close() {
          if (!exited) {
            const disconnected = new Promise<void>((resolve) => {
              const unsubscribe = bridge.onAgentDisconnect(agent.agentId, connectionId, () => { unsubscribe(); resolve(); });
            });
            client?.close();
            await disconnected;
            exited = true;
          }
          return { code: 0, signal: null };
        },
      };
    },
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const observation = await runtime.start(agent);
      assert.equal(bridge.isAgentConnected(agent.agentId, observation.connectionId!), true);
      assert.equal(readFileSync(agent.childSessionFile, "utf8"), history);
      await runtime.close(agent);
    }
    assert.notEqual(connections[0], connections[1]);
    assert.notEqual(secrets[0], secrets[1]);
    rmSync(agent.childSessionFile);
    await assert.rejects(runtime.start(agent), /PI_SUBAGENT_FORK_SESSION_MISSING/);
    assert.equal(existsSync(agent.childSessionFile), false, "must not recreate a header-only fork");
    assert.equal(connections.length, 2, "missing snapshot must fail before authentication/spawn");
  } finally {
    await runtime.close(agent);
    client?.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
