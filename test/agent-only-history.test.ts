import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBatchPayload } from "../src/core/message-batch.ts";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { readAgentHistory } from "../src/native/agent-history.ts";
import { agentIdentityText, agentMessageText } from "../src/tool-contract.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-history-"));
  const path = join(dir, "a.jsonl");
  const port = new FakeNativeStatePort({ rootSessionId: "native" });
  const state = new StateCore(port);
  state.registerRoot({ agentId: "r", name: "Root", childSessionFile: join(dir, "root.jsonl"), cwd: dir });
  state.createAgent({ agentId: "a", parentAgentId: "r", name: "Reader", childSessionFile: path, cwd: dir });
  return { state, path, port, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("minimal identity and sender template contain no workflow or transport metadata", () => {
  assert.equal(agentIdentityText("a", "r"), "Your Agent ID: a\nParent Agent ID: r");
  assert.equal(agentIdentityText("r", null), "Your Agent ID: r\nParent Agent ID: null");
  assert.equal(agentMessageText("r", "hello"), "[From Agent r]\nhello");
  assert.equal(agentMessageText("r", "原样保留\nsecond line"), "[From Agent r]\n原样保留\nsecond line");
});
test("coordination message content exposes reply correlation metadata to the model", () => {
  const content = agentMessageText("r", "please work", { messageId: "m1", createdAt: "2026-09-20T18:00:00.000Z", expectsReply: true, replyWithinMs: 60_000 });
  assert.match(content, /messageId: m1/);
  assert.match(content, /createdAt: 2026-09-20T18:00:00.000Z/);
  assert.match(content, /expectsReply: true/);
  assert.match(content, /replyWithinMs: 60000/);
  assert.match(content, /Final reply must set replyToMessageId: m1/);
  assert.ok(content.endsWith("\n\nplease work"));
});
test("bridge rejects obsolete Task protocol and accepts message-only create/send", () => {
  const message = { type: "message", messageId: "m", fromAgentId: "a", toAgentId: "r", text: "hi", delivery: "steer" };
  assert.equal(isBridgeMessage(message), true);
  assert.equal(isBridgeMessage({ ...message, taskId: "old" }), false);
  assert.equal(isBridgeMessage({ type: "task_complete", taskId: "old", outcome: "success" }), false);
  assert.equal(isBridgeMessage({ type: "child_create", requestId: "c", parentAgentId: "r", config: { name: "A", cwd: "/tmp" } }), true);
  assert.equal(isBridgeMessage({ type: "child_action", action: "read", requestId: "q", agentId: "a", waitMs: 1 }), false);
});
test("native history separates text/tool calls/results, omits reasoning, pages within one entry", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      { type: "message", id: "1", message: { role: "user", content: [{ type: "text", text: "question" }] } },
      { type: "message", id: "2", message: { role: "assistant", content: [{ type: "thinking", thinking: "hidden secret" }, { type: "text", text: "visible" }, { type: "toolCall", id: "call", name: "read", arguments: { path: "/tmp/x", token: "private" } }] } },
      { type: "message", id: "3", message: { role: "toolResult", toolCallId: "call", toolName: "read", content: [{ type: "text", text: "result" }] } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const types = ["user", "assistant", "tool_call", "tool_result"] as const;
    const items = [];
    for (let page = 1; page <= 4; page++) {
      const result = readAgentHistory(state, "r", "a", { types: [...types], limit: 1, page });
      items.unshift(...result.items);
    }
    assert.deepEqual(items.map((item) => item.type), types);
    assert.equal(items[2]?.toolCallId, items[3]?.toolCallId);
    assert.equal(JSON.stringify(items).includes("hidden secret"), false);
    assert.equal(JSON.stringify(items).includes("private"), false);
    appendFileSync(path, JSON.stringify({ type: "message", id: "4", message: { role: "assistant", content: "appended" } }) + "\n");
    assert.equal(readAgentHistory(state, "r", "a", { types: [...types], limit: 1 }).items[0]?.text, "appended");
  } finally { cleanup(); }
});
test("injected receipts surface as events while coordination messages stay registry-owned", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      { type: "message", id: "1", message: { role: "custom", customType: "pi-subagent-message", content: "[From Agent r]\nhi", details: { messageId: "m1" } } },
      { type: "message", id: "2", message: { role: "custom", customType: "pi-subagent-delivery-receipt", content: "m1 delivered to a", details: { messageId: "m1", outcome: "delivered" } } },
      { type: "message", id: "3", message: { role: "custom", customType: "pi-subagent-watchdog", content: "a did not reply in time", details: { messageId: "m2" } } },
    ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const items = readAgentHistory(state, "r", "a", { types: ["event"] }).items;
    const events = items.map((item) => item.event);
    assert.ok(events.includes("pi-subagent-delivery-receipt"));
    assert.ok(events.includes("pi-subagent-watchdog"));
    const receipt = items.find((item) => item.event === "pi-subagent-delivery-receipt");
    assert.equal(receipt?.text, "m1 delivered to a");
    assert.equal((receipt?.details as { messageId?: string }).messageId, "m1");
    // The coordination message copy is not duplicated — the registry owns it.
    assert.equal(events.includes("pi-subagent-message"), false);
    assert.equal(readAgentHistory(state, "r", "a").items.some((item) => item.text === "[From Agent r]\nhi"), false);
  } finally { cleanup(); }
});

test("native batch history keeps receipts separate and never duplicates registry arrivals", () => {
  const { state, path, cleanup } = fixture();
  try {
    const request = state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "work" });
    const batch = agentBatchPayload([
      { customType: "pi-subagent-message", content: "work", display: true, details: { messageId: request.messageId } },
      { customType: "pi-subagent-watchdog", content: "deadline", display: true, details: { messageId: "watch", token: "PRIVATE_TOKEN" } },
      { customType: "pi-subagent-delivery-receipt", content: "read", display: true, details: { messageId: "receipt" } },
    ]);
    writeFileSync(path, JSON.stringify({ type: "custom_message", id: "batch", ...batch }) + "\n");
    const items = readAgentHistory(state, "r", "a", { order: "oldest" }).items;
    assert.equal(items.filter((item) => item.type === "agent_message").length, 1);
    const events = items.filter((item) => item.entryId.startsWith("batch:"));
    assert.deepEqual(events.map((item) => item.event), ["pi-subagent-watchdog", "pi-subagent-delivery-receipt"]);
    assert.equal(new Set(events.map((item) => item.entryId)).size, 2);
    assert.doesNotMatch(JSON.stringify(items), /PRIVATE_TOKEN/);
  } finally { cleanup(); }
});

test("history bounds deeply nested tool arguments", () => {
  const { state, path, cleanup } = fixture();
  try {
    let argumentsValue: unknown = "DEEP_VALUE";
    for (let i = 0; i < 30; i++) argumentsValue = { nested: argumentsValue };
    writeFileSync(path, JSON.stringify({ type: "message", id: "deep", message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "fixture", arguments: argumentsValue }] } }) + "\n");
    const result = JSON.stringify(readAgentHistory(state, "r", "a", { types: ["tool_call"] }));
    assert.ok(result.includes("[truncated]"));
    assert.equal(result.includes("DEEP_VALUE"), false);
  } finally { cleanup(); }
});
test("history bounds wide tool arguments across sibling values", () => {
  const { state, path, cleanup } = fixture();
  try {
    const argumentsValue = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key${i}`, "x".repeat(16_384)]));
    writeFileSync(path, JSON.stringify({ type: "message", id: "wide", message: { role: "assistant", content: [{ type: "toolCall", id: "call", name: "fixture", arguments: argumentsValue }] } }) + "\n");
    const page = readAgentHistory(state, "r", "a", { types: ["tool_call"] });
    assert.equal(page.items[0]?.toolCallId, "call");
    assert.ok(JSON.stringify(page.items[0]).length < 34_000);
  } finally { cleanup(); }
});
test("same Message ID delivery updates are appended entries that show up on the next page-1 read", () => {
  const { state, cleanup } = fixture();
  try {
    const message = state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "hello" });
    const first = readAgentHistory(state, "r", "a", { types: ["agent_message"] });
    assert.equal(first.items[0]?.status, "accepted");
    state.markMessageDelivery(message.messageId, "delivered");
    const next = readAgentHistory(state, "r", "a", { types: ["agent_message"] });
    // Newest-first default: the appended delivered update sits on top.
    assert.equal(next.items[0]?.messageId, message.messageId);
    assert.equal(next.items[0]?.status, "delivered");
    assert.equal(next.items.length, 2);
  } finally { cleanup(); }
});
test("history rejects ancestor dialog", () => {
  const { state, cleanup } = fixture();
  try {
    assert.throws(() => readAgentHistory(state, "a", "r"), /HISTORY_FORBIDDEN/);
  } finally { cleanup(); }
});
