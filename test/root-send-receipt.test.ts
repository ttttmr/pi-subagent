import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDeliveryMessageIds, type AgentMessagePayload } from "../src/core/message-batch.ts";
import { RootRuntime } from "../src/extension.ts";
import type { AgentRecord, RuntimeLifecycleEvent } from "../src/core/types.ts";

function fakeAgent(): AgentRecord {
  return { agentId: "root-test", name: "Root", parentAgentId: null, rootSessionId: "root-test", childSessionFile: "root.jsonl", cwd: "/tmp", state: "open", activity: "idle", createdAt: "t", updatedAt: "t" };
}

function message(id: string) {
  return { messageId: id, fromAgentId: "child", toAgentId: "root-test", text: "hello", delivery: "followUp" as const, status: "accepted" as const, createdAt: "t", updatedAt: "t", expectsReply: false };
}

test("root send finishes as confirmed when the read lands inside the fast-path window", async () => {
  const events: RuntimeLifecycleEvent[] = [];
  let runtime!: RootRuntime;
  runtime = new RootRuntime({
    sendMessage: async () => { runtime.recordDelivery("m1", { observedAt: "t" }); },
  } as never, { observedAt: "t" }, () => "name", 1_000, { windowMs: 0 });
  runtime.onLifecycleEvent((event) => events.push(event));
  const result = await runtime.send(fakeAgent(), message("m1"));
  assert.equal(result.delivered, true);
  assert.equal(result.readConfirmed, undefined);
  assert.equal(events.length, 0);
});

test("root send past the fast-path window returns queued-unread and confirms late via the delivered event", async () => {
  const events: RuntimeLifecycleEvent[] = [];
  const runtime = new RootRuntime({
    sendMessage: async () => {},
  } as never, { observedAt: "t" }, () => "name", 10);
  runtime.onLifecycleEvent((event) => events.push(event));
  const result = await runtime.send(fakeAgent(), message("m1"));
  assert.equal(result.delivered, true);
  assert.equal(result.readConfirmed, false);
  runtime.recordDelivery("m1", { observedAt: "late" });
  assert.deepEqual(events, [{ type: "delivered", messageId: "m1", observation: { observedAt: "late" } }]);
  // A second late read never re-emits; the manager owns dedup from here.
  runtime.recordDelivery("m1", { observedAt: "later" });
  assert.equal(events.length, 1);
});

test("root batch confirms each pending send once after the envelope is consumed", async () => {
  const injected: AgentMessagePayload[] = [];
  const runtime = new RootRuntime({ sendMessage: (message: AgentMessagePayload) => { injected.push(message); } } as never,
    { observedAt: "t" }, () => "name", 5, { capacity: 2 });
  const events: RuntimeLifecycleEvent[] = [];
  runtime.onLifecycleEvent((event) => events.push(event));
  try {
    const results = await Promise.all([runtime.send(fakeAgent(), message("one")), runtime.send(fakeAgent(), message("two"))]);
    assert.ok(results.every((result) => result.readConfirmed === false));
    assert.equal(injected.length, 1);
    assert.equal(events.length, 0);
    for (let repeat = 0; repeat < 2; repeat++) for (const id of agentDeliveryMessageIds(injected[0]!)) runtime.recordDelivery(id, { observedAt: "read" });
    assert.deepEqual(events.map((event) => event.type === "delivered" ? event.messageId : event.type), ["one", "two"]);
  } finally { await runtime.close(); }
});

test("root outcome receipt wakes the sender with identifiers only", () => {
  const calls: { message: Record<string, unknown>; options: Record<string, unknown> }[] = [];
  const runtime = new RootRuntime({
    sendMessage: (message: Record<string, unknown>, options: Record<string, unknown>) => { calls.push({ message, options }); },
  } as never, { observedAt: "t" }, () => "name", 10);
  runtime.deliverOutcomeReceipt({ toAgentId: "root-test", peerAgentId: "child", messageId: "m1", outcome: "dropped", observedAt: "t", error: "PI_SUBAGENT_DROPPED: reader-exited" });
  runtime.box.flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.message.customType, "pi-subagent-delivery-receipt");
  assert.equal(calls[0]!.options.triggerTurn, true);
  assert.equal(calls[0]!.message.display, true);
  assert.match(String(calls[0]!.message.content), /Delivery dropped: message m1 \(root-test → child\)/);
  assert.equal((calls[0]!.message.details as Record<string, unknown>).peerAgentId, "child");
  assert.equal((calls[0]!.message.details as Record<string, unknown>).outcome, "dropped");
});
