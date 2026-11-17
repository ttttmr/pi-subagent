import assert from "node:assert/strict";
import { test } from "node:test";
import { piRuntimeActivity } from "../src/core/runtime-activity.ts";

const activityEvents = [
  ["agent_start", "generating"], ["tool_execution_start", "tool"], ["tool_execution_end", "generating"],
  ["auto_compaction_start", "compacting"], ["auto_compaction_end", "generating"],
  ["auto_retry_start", "retrying"], ["auto_retry_end", "generating"],
] as const;
for (const [type, activity] of activityEvents) {
  test(`Pi activity ${type} maps to ${activity} independently of the transport`, () => {
    assert.deepEqual(piRuntimeActivity({ type }), { activity });
  });
}

test("Pi activity keeps bounded tool details only during tool execution", () => {
  assert.deepEqual(piRuntimeActivity({ type: "tool_execution_start", toolName: "bash", args: { command: "echo ready", text: "private payload" } }), { activity: "tool", toolName: "bash: echo ready" });
  const long = piRuntimeActivity({ type: "tool_execution_start", toolName: "bash", args: { command: "中".repeat(100) } });
  assert.ok(Buffer.byteLength(long!.toolName!) <= 128);
  assert.deepEqual(piRuntimeActivity({ type: "tool_execution_end", toolName: "bash", args: { command: "old command" } }), { activity: "generating" });
});

test("Pi activity ignores non-activity events and inherited object keys", () => {
  for (const type of ["agent_end", "agent_settled", "message_update", "extension_ui_request", "rpc_exit", "unknown", "__proto__", "constructor", "toString"]) {
    assert.equal(piRuntimeActivity({ type }), undefined, type);
  }
});
