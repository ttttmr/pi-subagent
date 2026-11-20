import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_MESSAGE_BATCH_TYPE, agentBatchMembers, agentDeliveryMessageIds } from "../src/core/message-batch.ts";
import { MessageBox, type BoxedMessage } from "../src/core/message-box.ts";

const boxed = (deliverAs: "steer" | "followUp", customType = "kind"): BoxedMessage => ({
  message: { customType, content: `${customType} body`, display: true, details: { customType } },
  deliverAs,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a busy recipient keeps unread messages in the box instead of Pi's clearable queues", () => {
  const calls: string[] = [];
  const options = { capacity: 1, isIdle: () => false };
  const box = new MessageBox((message) => calls.push(message.customType), options);
  try {
    box.enqueue(boxed("followUp", "background-result"));
    box.enqueue(boxed("steer", "correction"));
    assert.equal(calls.length, 0, "busy messages must stay outside Pi's clearable queues");
    assert.equal(box.size, 2);
  } finally { box.dispose(); }
});

test("a burst inside the window becomes one model-visible envelope with one wake",  async () => {
  const calls: { customType: string; triggerTurn: boolean; deliverAs: string }[] = [];
  const box = new MessageBox((message, options) => calls.push({ customType: message.customType, ...options }), { windowMs: 30 });
  box.enqueue(boxed("followUp", "a"));
  box.enqueue(boxed("followUp", "b"));
  box.enqueue(boxed("followUp", "c"));
  assert.equal(calls.length, 0);
  await sleep(60);
  assert.deepEqual(calls, [
    { customType: AGENT_MESSAGE_BATCH_TYPE, triggerTurn: true, deliverAs: "followUp" },
  ]);
});

test("reaching capacity flushes immediately instead of waiting out the window", () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 10_000, capacity: 3 });
  box.enqueue(boxed("followUp"));
  box.enqueue(boxed("followUp"));
  box.enqueue(boxed("followUp"));
  assert.deepEqual(calls, [AGENT_MESSAGE_BATCH_TYPE]);
});

test("a steer flushes separately without promoting pending followUp messages",  () => {
  const calls: { customType: string; triggerTurn: boolean; deliverAs: string }[] = [];
  const box = new MessageBox((message, options) => calls.push({ customType: message.customType, ...options }), { windowMs: 10_000 });
  box.enqueue(boxed("followUp", "queued"));
  box.enqueue(boxed("steer", "urgent"));
  assert.deepEqual(calls, [
    { customType: "queued", triggerTurn: true, deliverAs: "followUp" },
    { customType: "urgent", triggerTurn: true, deliverAs: "steer" },
  ]);
});

test("dispose drops pending items so shutdown paths never inject them", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 20 });
  box.enqueue(boxed("followUp"));
  box.dispose();
  assert.equal(box.size, 0);
  await sleep(50);
  assert.equal(calls.length, 0);
});

test("a failed envelope is not silently retried and does not block later batches", () => {
  let calls = 0;
  const box = new MessageBox(() => { if (++calls === 1) throw new Error("injection failed"); }, { capacity: 2 });
  box.enqueue(boxed("followUp")); box.enqueue(boxed("followUp"));
  assert.equal(box.size, 0);
  box.enqueue(boxed("steer"));
  assert.equal(calls, 2);
  box.dispose();
});

test("a failed idle launch releases its latch and recovers only uncommitted envelopes on the next run", () => {
  let calls = 0;
  const injected: BoxedMessage["message"][] = [];
  const consumed: string[] = [];
  const box = new MessageBox((message) => {
    injected.push(message);
    if (++calls === 1) throw new Error("injection failed");
  }, { capacity: 1, isIdle: () => true, onConsumed: (message) => consumed.push(String(message.content)) });
  try {
    box.enqueue(boxed("followUp", "failed"));
    box.enqueue(boxed("steer", "starter"));
    assert.equal(calls, 2, "a failed launch must not block new arrivals");
    box.beginRun(injected[1]);
    assert.equal(box.size, 1, "only the failed handoff is recovered, not the current starter");
    box.confirmConsumed(injected[1]!);
    box.confirmConsumed(injected[1]!);
    assert.deepEqual(consumed, ["starter body"]);
    assert.equal(box.deliverAtBoundary("followUp"), true);
    box.confirmConsumed(injected[2]!);
    assert.deepEqual(consumed, ["starter body", "failed body"]);
    assert.equal(box.hasUnconfirmed, false);
  } finally { box.dispose(); }
});

test("pausing cancels an old wake timer until an explicit run resumes the box", async () => {
  const injected: boolean[] = [];
  const box = new MessageBox((_message, options) => injected.push(options.triggerTurn), { windowMs: 10, isIdle: () => true });
  try {
    box.enqueue(boxed("followUp"));
    box.pause();
    await sleep(25);
    box.flush();
    assert.deepEqual(injected, []);
    assert.equal(box.size, 1);
    box.beginRun();
    assert.equal(box.deliverAtBoundary("followUp"), true);
    assert.deepEqual(injected, [false]);
  } finally { box.dispose(); }
});

test("batch retains member identity, bodies and correlation while receipts cannot create read acknowledgements", () => {
  const calls: BoxedMessage["message"][] = [];
  const box = new MessageBox((message) => { calls.push(message); }, { capacity: 3 });
  for (const messageId of ["one", "two"]) box.enqueue({ deliverAs: "followUp", message: { customType: "pi-subagent-message", content: messageId, display: true, details: { messageId, replyToMessageId: `request-${messageId}`, expectsReply: false } } });
  box.enqueue({ deliverAs: "followUp", message: { customType: "receipt", content: "receipt", display: true, details: { messageId: "not-an-arrival" } } });
  assert.equal(calls.length, 1);
  assert.deepEqual(agentBatchMembers(calls[0]!).map((member) => member.content), ["one", "two", "receipt"]);
  assert.equal(agentBatchMembers(calls[0]!)[1]!.details!.replyToMessageId, "request-two");
  assert.deepEqual(agentDeliveryMessageIds(calls[0]!), ["one", "two"]);
  assert.deepEqual(agentDeliveryMessageIds({ customType: AGENT_MESSAGE_BATCH_TYPE, details: { version: 1, messages: [{ customType: AGENT_MESSAGE_BATCH_TYPE }] } }), []);
});

test("the window starts at the first item so a mid-window arrival joins the batch, not a new window", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 40 });
  box.enqueue(boxed("followUp", "first"));
  await sleep(25);
  box.enqueue(boxed("followUp", "second"));
  await sleep(25);
  // At t=50 both are out: a debounced window would have held "first" until t=65.
  assert.deepEqual(calls, [AGENT_MESSAGE_BATCH_TYPE]);
});

test("a disposed box stays sealed so a shutdown-racing item is refused instead of injecting", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 20 });
  box.enqueue(boxed("followUp", "pending"));
  box.dispose();
  assert.throws(() => box.enqueue(boxed("followUp", "late")), /MESSAGE_BOX_SEALED/);
  assert.throws(() => box.enqueue(boxed("steer", "urgent-late")), /MESSAGE_BOX_SEALED/);
  await sleep(50);
  assert.equal(calls.length, 0);
});
