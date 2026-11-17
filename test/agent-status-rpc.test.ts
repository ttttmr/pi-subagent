import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient, type RpcEvent } from "../src/rpc/client.ts";

test("agent status emits real RPC frames while idle and clears without a model turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-agent-status-rpc-"));
  const client = RpcClient.spawn({
    command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
    args: ["--mode", "rpc", "--no-session", "--no-extensions", "--extension", new URL("./fixtures/agent-status-extension.ts", import.meta.url).pathname],
    cwd,
    timeoutMs: 10_000,
  });
  const events: RpcEvent[] = [];
  const unsubscribe = client.onEvent((event) => events.push(event));
  try {
    const ready = await client.request({ type: "get_commands" });
    assert.equal(ready.success, true, ready.error ?? "RPC get_commands failed");
    assert.ok((ready.data as { commands: Array<{ name: string }> }).commands.some((command) => command.name === "agent-status-fixture"));
    for (const [action, expected] of [["create", "Agents: 1 idle"], ["active", "Agents: 1 active"], ["idle", "Agents: 1 idle"], ["close", undefined]] as const) {
      let cancel!: () => void;
      const status = new Promise<RpcEvent>((resolve, reject) => {
        const timer = setTimeout(() => { off(); reject(new Error(`AGENT_STATUS_RPC_TIMEOUT: ${action}`)); }, 5_000);
        const off = client.onEvent((event) => {
          if (event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "pi-subagent" && event.statusText === expected) {
            clearTimeout(timer); off(); resolve(event);
          }
        });
        cancel = () => { clearTimeout(timer); off(); };
      });
      try {
        const [response, frame] = await Promise.all([client.request({ type: "prompt", message: `/agent-status-fixture ${action}` }), status]);
        assert.equal(response.success, true, response.error ?? "RPC fixture command failed");
        assert.equal(frame.statusText, expected);
      } finally { cancel(); }
    }
    assert.equal(events.some((event) => event.type === "agent_start" || event.type === "message_start"), false, "fixture commands must never start a model turn");
  } finally {
    unsubscribe();
    try {
      const exit = await client.close(5_000);
      assert.equal(exit.code, 0); assert.equal(exit.signal, null);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
});
