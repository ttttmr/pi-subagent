import assert from "node:assert/strict";
import { test } from "node:test";
import { createBridgeDecoder, isBridgeMessage, MAX_BRIDGE_LINE_BYTES } from "../src/bridge/protocol.ts";
import { encodeJsonl, MAX_RPC_LINE_BYTES, StrictJsonlDecoder } from "../src/rpc/line-codec.ts";

test("bridge rejects malformed JSON shapes before routing", () => {
  const received: unknown[] = [];
  const rejected: Error[] = [];
  const decoder = createBridgeDecoder((message) => received.push(message), (_line, error) => rejected.push(error));
  const invalid = [null, [], 5, {}, { type: "hello" }, { type: "message", text: 42 },
    { type: "child_create", requestId: "r", parentAgentId: "a", task: "work", config: { cwd: "/tmp", model: null } },
    { type: "child_action", requestId: "r", action: "close", agentId: ["a"] },
    { type: "task_complete", taskId: "t", outcome: "invented" }];
  for (const value of invalid) decoder.push(`${JSON.stringify(value)}\n`);
  assert.equal(received.length, 0);
  assert.equal(rejected.length, invalid.length);
  decoder.push('{"type":"hello","agentId":"a","connectionId":"g","token":"secret"}\n');
  assert.equal(received.length, 1);
  assert.equal(isBridgeMessage({ type: "message", messageId: "m", fromAgentId: "a", toAgentId: "r", kind: "message", text: "x".repeat(65_537) }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "r", action: "list", excludeStates: ["closed"] }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "r", action: "list", excludeStates: [] }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "r", action: "list", excludeStates: ["closed", "bogus"] }), false);
  assert.equal(isBridgeMessage({ type: "delivery_receipt", messageId: "m", toAgentId: "a", peerAgentId: "b", outcome: "delivered", observedAt: "t" }), true);
  assert.equal(isBridgeMessage({ type: "delivery_receipt", messageId: "m", toAgentId: "a", peerAgentId: "b", outcome: "dropped", observedAt: "t", senderName: "Root", peerName: "Worker", error: "PI_SUBAGENT_DROPPED: reader-exited" }), true);
  assert.equal(isBridgeMessage({ type: "delivery_receipt", messageId: "m", toAgentId: "a", peerAgentId: "b", outcome: "unknown", observedAt: "t" }), false);
  assert.equal(isBridgeMessage({ type: "read_receipt", messageId: "m", toAgentId: "a", readByAgentId: "b", observedAt: "t" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a", model: { provider: "fixture", id: "model" } }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a", thinkingLevel: "high" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a", model: { provider: "fixture" } }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a", thinkingLevel: "invalid" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "c", action: "config", agentId: "a", model: { provider: "fixture", id: "model" }, tools: [] }), false);
  // models action: all/query/provider/modelType/detail allowed, agentId forbidden,
  // foreign fields rejected, models fields rejected on other actions.
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", query: "alpha 1.5", provider: "fixture", all: true, detail: true, modelType: "chat" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", modelType: "classifier" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", modelType: "bogus" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", agentId: "a" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", detail: "yes" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", all: "yes" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "models", query: "x".repeat(257) }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "list", all: true }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "m", action: "status", agentId: "a", query: "x" }), false);
});

test("parent-to-child inbound frames validate their own shapes", () => {
  // inbound_message carries a full business envelope; inbound_result is the queue ack;
  // close_request is a bare shutdown signal. None reuse the child-to-parent `message` shape.
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "followUp", createdAt: "t", expectsReply: false }), true);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "steer", createdAt: "t", expectsReply: true, replyWithinMs: 60_000 }), true);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "", delivery: "followUp" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "x".repeat(65_537), delivery: "followUp" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "nextTurn" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "followUp", outcome: "dropped" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_result", messageId: "m", accepted: true }), true);
  assert.equal(isBridgeMessage({ type: "inbound_result", messageId: "m", accepted: false, error: "PI_SUBAGENT_MESSAGE_INVALID" }), true);
  assert.equal(isBridgeMessage({ type: "inbound_result", messageId: "m" }), false);
  assert.equal(isBridgeMessage({ type: "inbound_result", messageId: "m", accepted: "yes" }), false);
  assert.equal(isBridgeMessage({ type: "close_request" }), true);
});

test("oversized complete and partial bridge lines use the malformed callback", () => {
  const errors: Error[] = [];
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value), (_line, error) => errors.push(error), { maxLineBytes: MAX_BRIDGE_LINE_BYTES });
  decoder.push(JSON.stringify("x".repeat(MAX_BRIDGE_LINE_BYTES)) + "\n");
  decoder.push("x".repeat(MAX_BRIDGE_LINE_BYTES + 1));
  assert.equal(errors.length, 2);
  assert.equal(values.length, 0);
  decoder.push("\n{}\n");
  assert.deepEqual(values, [{}]);
});

test("oversized partial lines discard only through the next LF", () => {
  const errors: Error[] = [];
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value), (_line, error) => errors.push(error), { maxLineBytes: 32 });
  decoder.push("x".repeat(33));
  decoder.push("D6ukwz8hYp");
  decoder.push("\n{\"ok\":true}\n");
  assert.equal(errors.length, 1);
  assert.equal(values.length, 1);
  assert.deepEqual(values[0], { ok: true });
});

test("split CRLF stays within the configured JSONL bound", () => {
  const errors: Error[] = [];
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value), (_line, error) => errors.push(error), { maxLineBytes: 2 });
  decoder.push("{}\r");
  decoder.push("\n");
  assert.deepEqual(values, [{}]);
  assert.deepEqual(errors, []);
});

test("encoder and decoder validate configured JSONL bounds", () => {
  assert.throws(() => encodeJsonl({}, { maxLineBytes: Number.NaN }), /positive safe integer/);
  assert.throws(() => encodeJsonl({}, { maxLineBytes: 1.5 }), /positive safe integer/);
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value), undefined, { maxLineBytes: MAX_RPC_LINE_BYTES });
  decoder.push(JSON.stringify({ text: "x".repeat(1_100_000) }) + "\n");
  assert.equal(values.length, 1);
});

test("unbounded JSONL accepts large valid frames when no protocol bound is supplied", () => {
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value));
  decoder.push(JSON.stringify({ text: "x".repeat(1_100_000) }) + "\n");
  assert.equal(values.length, 1);
});

test("message_result carries an optional bounded recipient snapshot", () => {
  const base = { type: "message_result", messageId: "m", status: "accepted", readState: "queued" };
  assert.equal(isBridgeMessage(base), true);
  assert.equal(isBridgeMessage({ ...base, recipient: { state: "open", activity: "tool", toolName: "bash", activityForMs: 72_000_000 } }), true);
  assert.equal(isBridgeMessage({ ...base, recipient: { state: "open", activity: "napping" } }), false);
  assert.equal(isBridgeMessage({ ...base, recipient: { state: "open", activity: "tool", activityForMs: -1 } }), false);
  assert.equal(isBridgeMessage({ ...base, recipient: "busy" }), false);
});

test("send summary states the outcome without instructions", async () => {
  const { sendResultSummary, sendToolResult } = await import("../src/core/send-summary.ts");
  assert.equal(sendResultSummary({ status: "delivered", readState: "read" }), "Read by the recipient.");
  assert.equal(sendResultSummary({ status: "accepted", readState: "queued", delivery: "followUp", recipient: { state: "open", activity: "generating", activityForMs: 30_000 } }),
    "Not read yet: the recipient is generating for 30s; a followUp is read when its current turn ends.");
  assert.equal(sendResultSummary({ status: "accepted", readState: "queued", delivery: "steer", recipient: { state: "open", activity: "tool", toolName: "bash", activityForMs: 16 * 3_600_000 } }),
    "Not read yet: the recipient is running bash for 16h; a steer is read at its next model/tool boundary.");
  assert.equal(sendResultSummary({ status: "accepted", readState: "unconfirmed", recipient: { state: "open", activity: "idle", activityForMs: 300_000 } }),
    "Not read yet: the recipient is idle for 5m and has not consumed it.");
  assert.equal(sendResultSummary({ status: "accepted", readState: "queued", expectsReply: true, replyWithinMs: 7_200_000 }),
    "Not read yet: the recipient is busy; a followUp is read when its current turn ends. Reply expected within 2h.");
  assert.equal(sendResultSummary({ status: "delivered", readState: "read", expectsReply: true }),
    "Read by the recipient. Reply expected within 20m.");
  assert.equal(sendResultSummary({ status: "failed", expectsReply: true }), "Not delivered.");
  // No imperative advice: no tool names to call, no "do not"/"should".
  for (const text of [sendResultSummary({ status: "accepted", readState: "queued", recipient: { state: "open", activity: "tool", toolName: "bash", activityForMs: 3_600_000 } }), sendResultSummary({ status: "unknown" })])
    assert.doesNotMatch(text, /agent_|interrupt|do not|should|inspect|resend/i);
  // Model-visible text only; structured details stay unchanged for the TUI.
  const result = sendToolResult({ status: "accepted" as const, readState: "queued" as const }, { delivery: "followUp" });
  assert.match(result.content[0].text, /"summary":"Not read yet/);
  assert.equal("summary" in result.details, false);
});
