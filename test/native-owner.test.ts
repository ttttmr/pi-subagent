import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient, type RpcEvent } from "../src/rpc/client.ts";

test("two native roots cannot acquire the same session owner (no model turns)", async () => {
  const cwd = await mkdtemp("/tmp/pi-subagent-native-owner-");
  const sessionFile = join(cwd, "root.jsonl");
  const clients: RpcClient[] = [];
  function start(events: RpcEvent[]) {
    const client = RpcClient.spawn({
      command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
      args: ["--mode", "rpc", "--model", "openai-codex/gpt-5.6-luna", "--thinking", "high", "--session", sessionFile, "--no-extensions", "--extension", new URL("../", import.meta.url).pathname],
      cwd, timeoutMs: 10_000,
    });
    client.onEvent((event) => events.push(event));
    clients.push(client);
    return client;
  }
  try {
    const first = start([]);
    assert.equal((await first.request({ type: "get_state" })).success, true);
    const ownerBefore = await readFile(`${sessionFile}.pi-subagent-owner`, "utf8");
    const events: RpcEvent[] = [];
    const second = start(events);
    assert.equal((await second.request({ type: "get_state" })).success, true);
    assert.match(JSON.stringify(events), /ROOT_OWNER_CONFLICT/);
    assert.equal(await readFile(`${sessionFile}.pi-subagent-owner`, "utf8"), ownerBefore);
    const secondExit = await second.close(5_000, false);
    assert.equal(secondExit.code, 0);
    assert.equal(first.exited, false);
    assert.equal(await readFile(`${sessionFile}.pi-subagent-owner`, "utf8"), ownerBefore);
  } finally {
    for (const client of clients.reverse()) {
      const exit = await client.close(5_000, false);
      assert.equal(exit.code, 0);
      assert.equal(exit.signal, null);
    }
    await rm(cwd, { recursive: true, force: true });
  }
});
