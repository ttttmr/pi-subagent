import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { RpcClient } from "../src/rpc/client.ts";

for (const entry of ["../src/extension.ts", "../"]) {
test(`host entry ${entry} loads from a clean working directory without a model turn`, async () => {
  const cwd = await mkdtemp("/tmp/pi-subagent-clean-load-");
  const client = RpcClient.spawn({
    command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
    args: ["--mode", "rpc", "--model", "openai-codex/gpt-5.6-luna", "--thinking", "high", "--no-session", "--no-extensions", "--extension", new URL(entry, import.meta.url).pathname],
    cwd,
    timeoutMs: 10_000,
  });
  try {
    const response = await client.request({ type: "get_commands" }, 10_000);
    assert.equal(response.success, true, response.error ?? "RPC command failed");
    const commands = (response.data as { commands?: Array<{ name: string }> } | undefined)?.commands ?? [];
    assert.equal(commands.length > 0, true);
  } finally {
    try {
      const exit = await client.close(5_000, false);
      assert.equal(exit.code, 0);
      assert.equal(exit.signal, null);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }
});
}
