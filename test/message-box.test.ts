import { test } from "node:test";
import assert from "node:assert/strict";
import { MessageBox, type BoxedMessage } from "../src/core/message-box.ts";

const boxed = (deliverAs: "steer" | "followUp", customType = "kind"): BoxedMessage => ({
  message: { customType, content: `${customType} body`, display: true, details: { customType } },
  deliverAs,
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a burst inside the window flushes as one batch and only the last item triggers a turn", async () => {
  const calls: { customType: string; triggerTurn: boolean; deliverAs: string }[] = [];
  const box = new MessageBox((message, options) => calls.push({ customType: message.customType, ...options }), { windowMs: 30 });
  box.enqueue(boxed("followUp", "a"));
  box.enqueue(boxed("followUp", "b"));
  box.enqueue(boxed("followUp", "c"));
  assert.equal(calls.length, 0);
  await sleep(60);
  assert.deepEqual(calls, [
    { customType: "a", triggerTurn: false, deliverAs: "followUp" },
    { customType: "b", triggerTurn: false, deliverAs: "followUp" },
    { customType: "c", triggerTurn: true, deliverAs: "followUp" },
  ]);
});

test("reaching capacity flushes immediately instead of waiting out the window", () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 10_000, capacity: 3 });
  box.enqueue(boxed("followUp"));
  box.enqueue(boxed("followUp"));
  box.enqueue(boxed("followUp"));
  assert.deepEqual(calls, ["kind", "kind", "kind"]);
});

test("a steer flushes immediately and takes the pending batch along, preserving order and modes", () => {
  const calls: { customType: string; triggerTurn: boolean; deliverAs: string }[] = [];
  const box = new MessageBox((message, options) => calls.push({ customType: message.customType, ...options }), { windowMs: 10_000 });
  box.enqueue(boxed("followUp", "queued"));
  box.enqueue(boxed("steer", "urgent"));
  assert.deepEqual(calls, [
    { customType: "queued", triggerTurn: false, deliverAs: "followUp" },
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

test("a throwing injection does not sink the rest of the batch", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => {
    if (message.customType === "bad") throw new Error("nope");
    calls.push(message.customType);
  }, { windowMs: 20 });
  box.enqueue(boxed("followUp", "good-1"));
  box.enqueue(boxed("followUp", "bad"));
  box.enqueue(boxed("followUp", "good-2"));
  await sleep(50);
  assert.deepEqual(calls, ["good-1", "good-2"]);
});

test("the window starts at the first item so a mid-window arrival joins the batch, not a new window", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 40 });
  box.enqueue(boxed("followUp", "first"));
  await sleep(25);
  box.enqueue(boxed("followUp", "second"));
  await sleep(25);
  // At t=50 both are out: a debounced window would have held "first" until t=65.
  assert.deepEqual(calls, ["first", "second"]);
});

test("a disposed box stays sealed so a shutdown-racing item drops instead of injecting", async () => {
  const calls: string[] = [];
  const box = new MessageBox((message) => calls.push(message.customType), { windowMs: 20 });
  box.enqueue(boxed("followUp", "pending"));
  box.dispose();
  box.enqueue(boxed("followUp", "late"));
  box.enqueue(boxed("steer", "urgent-late"));
  await sleep(50);
  assert.equal(calls.length, 0);
});
