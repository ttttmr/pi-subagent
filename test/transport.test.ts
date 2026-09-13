import assert from "node:assert/strict";
import { test } from "node:test";
import { StrictJsonlDecoder, encodeJsonl } from "../src/rpc/line-codec.ts";
import { ParentWatchdog } from "../src/lifecycle/watchdog.ts";

 test("RPC JSONL splits only on LF and preserves Unicode separators in JSON strings", () => {
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value));
  const wire = encodeJsonl({ text: "before\u2028after\u2029end" });
  decoder.push(Buffer.from(wire.slice(0, 5), "utf8"));
  decoder.push(Buffer.from(wire.slice(5), "utf8"));
  decoder.end();
  assert.deepEqual(values, [{ text: "before\u2028after\u2029end" }]);
});

test("parent watchdog exits through the callback without spawning a reaper", async () => {
  let alive = true;
  let exits = 0;
  const watchdog = new ParentWatchdog({
    parentPid: 42,
    expectedIdentity: "test-parent-generation",
    intervalMs: 5,
    isAlive: () => alive,
    onParentExit: () => { exits += 1; },
  });
  watchdog.start();
  alive = false;
  await new Promise((resolve) => setTimeout(resolve, 20));
  watchdog.stop();
  assert.equal(exits, 1);
});
