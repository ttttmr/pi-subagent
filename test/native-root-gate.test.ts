import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient } from "../src/rpc/client.ts";

test("real root tool rejects create before the native first-assistant persistence gate", async () => {
  const cwd = await mkdtemp("/tmp/pi-subagent-native-root-gate-");
  const client = RpcClient.spawn({
    command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
    args: ["--mode", "rpc", "--model", "openai-codex/gpt-5.6-luna", "--thinking", "high", "--session", join(cwd, "root.jsonl"), "--no-extensions", "--extension", new URL("./fixtures/native-gate-extension.ts", import.meta.url).pathname],
    cwd, timeoutMs: 10_000,
  });
  try {
    assert.equal((await client.request({ type: "get_state" })).success, true);
    assert.equal((await client.request({ type: "prompt", message: "/native_gate_probe" })).success, true);
    const result = JSON.parse(await readFile(join(cwd, "native-gate-result.json"), "utf8"));
    assert.match(result.error, /PERSISTENCE_UNAVAILABLE/);
    assert.deepEqual(result.after, result.before);
    assert.deepEqual(result.after.map((entry: { type: string }) => entry.type), ["model_change", "thinking_level_change"]);
    assert.equal(result.after[0].provider, "openai-codex");
    assert.equal(result.after[0].modelId, "gpt-5.6-luna");
    assert.equal(result.after[1].thinkingLevel, "high");
  } finally {
    const exit = await client.close(5_000, false);
    assert.equal(exit.code, 0);
    assert.equal(exit.signal, null);
    await rm(cwd, { recursive: true, force: true });
  }
});
