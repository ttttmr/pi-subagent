import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDeliveryMessageIds } from "../src/core/message-batch.ts";
import { MessageBox } from "../src/core/message-box.ts";
import type { BoxedMessage } from "../src/core/message-box.ts";

/** Injected envelope = what would go to pi.sendMessage. */
interface Injected {
  message: { customType: string; content: string; display: boolean; details?: Record<string, unknown> };
  options: { triggerTurn: boolean; deliverAs: "steer" | "followUp" };
}

function makeCollector() {
  const injections: Injected[] = [];
  const send = (message: Injected["message"], options: Injected["options"]) => {
    injections.push({ message, options });
  };
  return { injections, send };
}

test("window coalesces followUps into one batch with triggerTurn only on the envelope", () => {
  const { injections, send } = makeCollector();
  const box = new MessageBox(send, { windowMs: 10 });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "A", display: true, details: { messageId: "a" } }, deliverAs: "followUp" });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "B", display: true, details: { messageId: "b" } }, deliverAs: "followUp" });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "C", display: true, details: { messageId: "c" } }, deliverAs: "followUp" });
  assert.equal(injections.length, 0, "window has not fired yet");
  box.flush();
  assert.equal(injections.length, 1, "one envelope for the whole batch");
  assert.equal(injections[0]!.options.triggerTurn, true);
  assert.equal(injections[0]!.options.deliverAs, "followUp");
  // All members are inside the batch payload — assert via the batch helper
  assert.deepEqual(agentDeliveryMessageIds(injections[0]!.message), ["a", "b", "c"]);
  box.dispose();
});

test("steer flushes immediately, separately from buffered followUps", () => {
  const { injections, send } = makeCollector();
  const box = new MessageBox(send, { windowMs: 10000 });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "F1", display: true, details: { messageId: "f1" } }, deliverAs: "followUp" });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "S", display: true, details: { messageId: "s" } }, deliverAs: "steer" });
  // The followUp flushes first (its envelope), then the steer as its own envelope.
  assert.equal(injections.length, 2);
  assert.equal(injections[0]!.options.deliverAs, "followUp");
  assert.deepEqual(agentDeliveryMessageIds(injections[0]!.message), ["f1"]);
  assert.equal(injections[1]!.options.deliverAs, "steer");
  assert.deepEqual(agentDeliveryMessageIds(injections[1]!.message), ["s"]);
  box.dispose();
});

test("capacity forces an immediate flush", () => {
  const { injections, send } = makeCollector();
  const box = new MessageBox(send, { windowMs: 10000, capacity: 3 });
  for (const [i, id] of ["a", "b", "c", "d"].entries()) {
    box.enqueue({ message: { customType: "pi-subagent-message", content: `M${i}`, display: true, details: { messageId: id } }, deliverAs: "followUp" });
  }
  assert.equal(injections.length, 1, "capacity hit flushes without waiting for the window");
  assert.deepEqual(agentDeliveryMessageIds(injections[0]!.message), ["a", "b", "c"]);
  box.flush();
  assert.equal(injections.length, 2);
  assert.deepEqual(agentDeliveryMessageIds(injections[1]!.message), ["d"]);
  box.dispose();
});

test("dispose drops pending messages and refuses new ones", () => {
  const { injections, send } = makeCollector();
  const box = new MessageBox(send, { windowMs: 10000 });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "A", display: true, details: { messageId: "a" } }, deliverAs: "followUp" });
  box.dispose();
  // Refused loudly: the caller must not acknowledge an arrival nobody will deliver.
  assert.throws(() => box.enqueue({ message: { customType: "pi-subagent-message", content: "B", display: true, details: { messageId: "b" } }, deliverAs: "followUp" }), /MESSAGE_BOX_SEALED/);
  assert.equal(injections.length, 0);
});

test("different delivery modes never share an envelope", () => {
  const { injections, send } = makeCollector();
  const box = new MessageBox(send, { windowMs: 10000 });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "F", display: true, details: { messageId: "f" } }, deliverAs: "followUp" });
  box.enqueue({ message: { customType: "pi-subagent-message", content: "S", display: true, details: { messageId: "s" } }, deliverAs: "steer" });
  assert.equal(injections.length, 2);
  assert.equal(injections[0]!.options.deliverAs, "followUp");
  assert.equal(injections[1]!.options.deliverAs, "steer");
  box.dispose();
});
