import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    const items = []; let cursor: string | undefined;
    for (let i = 0; i < 4; i++) {
      const page = readAgentHistory(state, "r", "a", { types: [...types], cursor, limit: 1 });
      items.push(...page.items); cursor = page.nextCursor;
    }
    assert.deepEqual(items.map((item) => item.type), types);
    assert.equal(items[2]?.toolCallId, items[3]?.toolCallId);
    assert.equal(JSON.stringify(items).includes("hidden secret"), false);
    assert.equal(JSON.stringify(items).includes("private"), false);
    assert.equal(readAgentHistory(state, "r", "a", { types: [...types], cursor }).items.length, 0);
    appendFileSync(path, JSON.stringify({ type: "message", id: "4", message: { role: "assistant", content: "appended" } }) + "\n");
    assert.equal(readAgentHistory(state, "r", "a", { types: [...types], cursor }).items[0]?.text, "appended");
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
test("same Message ID delivery updates appear after an end cursor, not lost to deduplication", () => {
  const { state, cleanup } = fixture();
  try {
    const message = state.acceptMessage({ fromAgentId: "r", toAgentId: "a", text: "hello" });
    const first = readAgentHistory(state, "r", "a", { types: ["agent_message"] });
    assert.equal(first.items[0]?.status, "accepted");
    state.markMessageDelivery(message.messageId, "delivered");
    const next = readAgentHistory(state, "r", "a", { types: ["agent_message"], cursor: first.nextCursor });
    assert.equal(next.items[0]?.messageId, message.messageId);
    assert.equal(next.items[0]?.status, "delivered");
  } finally { cleanup(); }
});
test("history rejects ancestor dialog and cursor reuse across target/filter", () => {
  const { state, cleanup } = fixture();
  try {
    assert.throws(() => readAgentHistory(state, "a", "r"), /HISTORY_FORBIDDEN/);
    const page = readAgentHistory(state, "r", "a");
    assert.throws(() => readAgentHistory(state, "r", "r", { cursor: page.nextCursor }), /CURSOR_INVALID/);
    assert.throws(() => readAgentHistory(state, "r", "a", { cursor: page.nextCursor, types: ["assistant"] }), /CURSOR_INVALID/);
  } finally { cleanup(); }
});
