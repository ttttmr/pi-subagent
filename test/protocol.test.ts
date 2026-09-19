import assert from "node:assert/strict";
import { test } from "node:test";
import { createBridgeDecoder, isBridgeMessage } from "../src/bridge/protocol.ts";
import { MAX_RPC_LINE_BYTES, StrictJsonlDecoder } from "../src/rpc/line-codec.ts";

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
});

test("parent-to-child inbound frames validate their own shapes", () => {
  // inbound_message carries a full business envelope; inbound_result is the queue ack;
  // close_request is a bare shutdown signal. None reuse the child-to-parent `message` shape.
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "followUp" }), true);
  assert.equal(isBridgeMessage({ type: "inbound_message", messageId: "m", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "steer" }), true);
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

test("oversized complete and partial lines use the malformed callback", () => {
  const errors: Error[] = [];
  const values: unknown[] = [];
  const decoder = new StrictJsonlDecoder((value) => values.push(value), (_line, error) => errors.push(error));
  decoder.push(JSON.stringify("x".repeat(MAX_RPC_LINE_BYTES)) + "\n");
  decoder.push("x".repeat(MAX_RPC_LINE_BYTES + 1));
  assert.equal(errors.length, 2);
  assert.equal(values.length, 0);
  decoder.push("{}\n");
  assert.deepEqual(values, [{}]);
});
