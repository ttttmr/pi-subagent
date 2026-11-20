import assert from "node:assert/strict";
import { test } from "node:test";
import { ParentWatchdog } from "../src/lifecycle/watchdog.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the parent watchdog fires on evidence of exit, not when the identity lookup fails", { skip: process.platform === "linux" ? "identity comes from /proc on Linux" : false }, async () => {
  const identity = getProcessIdentity(process.pid)!;
  let fired = 0;
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent"; // ps cannot run for a while
  const live = new ParentWatchdog({ parentPid: process.pid, expectedIdentity: identity, intervalMs: 10, onParentExit: () => { fired++; } });
  try {
    live.start();
    await sleep(150);
    assert.equal(fired, 0, "an unreadable identity is not a parent death");
  } finally { live.stop(); process.env.PATH = path; }
  const gone = new ParentWatchdog({ parentPid: 2 ** 22 + 54_321, expectedIdentity: identity, intervalMs: 10, onParentExit: () => { fired++; } });
  gone.start();
  await sleep(100);
  gone.stop();
  assert.equal(fired, 1, "a missing PID is");
});
