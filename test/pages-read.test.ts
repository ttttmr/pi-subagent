import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { readAgentHistory } from "../src/native/agent-history.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-pages-"));
  const path = join(dir, "a.jsonl");
  const port = new FakeNativeStatePort({ rootSessionId: "native" });
  const state = new StateCore(port);
  state.registerRoot({ agentId: "r", name: "Root", childSessionFile: join(dir, "root.jsonl"), cwd: dir });
  state.createAgent({ agentId: "a", parentAgentId: "r", name: "Reader", childSessionFile: path, cwd: dir });
  return { state, path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const entry = (id: string, text: string, timestamp?: string) => ({
  type: "message", id, ...(timestamp ? { timestamp } : {}), message: { role: "assistant", content: [{ type: "text", text }] },
});

test("ordering and paging are independent: newest first by default, oldest for chronological reads", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      entry("1", "oldest", "2026-09-18T03:00:00Z"),
      entry("2", "mid", "2026-09-18T04:00:00Z"),
      entry("3", "newest", "2026-09-18T05:00:00Z"),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    // Default (newest-first): page 1 opens on the latest activity, newest on top.
    const first = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2 });
    assert.deepEqual(first.items.map((item) => item.text), ["newest", "mid"]);
    assert.equal(first.hasMore, true);
    const second = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2, page: 2 });
    assert.deepEqual(second.items.map((item) => item.text), ["oldest"]);
    assert.equal(second.hasMore, false);
    // order: oldest flips the presentation without moving the page windows.
    const chronological = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2, order: "oldest" });
    assert.deepEqual(chronological.items.map((item) => item.text), ["oldest", "mid"]);
    assert.equal(chronological.hasMore, true);
    const chronologicalPage2 = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2, page: 2, order: "oldest" });
    assert.deepEqual(chronologicalPage2.items.map((item) => item.text), ["newest"]);
    // A page past the end is empty, not an error.
    const empty = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2, page: 3 });
    assert.deepEqual(empty.items, []);
    // Newly appended entries shift into page 1: every read is a fresh snapshot.
    appendFileSync(path, JSON.stringify(entry("4", "later", "2026-09-18T06:00:00Z")) + "\n");
    const refreshed = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2 });
    assert.deepEqual(refreshed.items.map((item) => item.text), ["later", "newest"]);
  } finally { cleanup(); }
});

test("pages honour the type filter: they return matching items, not raw entries", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      entry("1", "first assistant", "2026-09-18T03:00:00Z"),
      { type: "message", id: "2", timestamp: "2026-09-18T04:00:00Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "output" }] } },
      entry("3", "second assistant", "2026-09-18T05:00:00Z"),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const page = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 1 });
    assert.deepEqual(page.items.map((item) => item.text), ["second assistant"]);
    assert.equal(page.hasMore, true);
    const older = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 1, page: 2 });
    assert.deepEqual(older.items.map((item) => item.text), ["first assistant"]);
  } finally { cleanup(); }
});

test("pages merge the registry and native streams by timestamp, registry first on ties", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      entry("1", "old native", "2026-09-18T03:00:00Z"),
      entry("2", "new native", "2026-09-18T05:00:00Z"),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    // Registry items carry no timestamp in the fake port, so they tie as oldest.
    state.acceptMessage({ messageId: "m1", fromAgentId: "r", toAgentId: "a", text: "registry message" });
    const page = readAgentHistory(state, "r", "a", { limit: 10 });
    const label = (item: { type: string; text?: string; event?: string }) => item.type === "event" ? item.event : item.text;
    // Newest-first default, timestamp ties resolved registry-before-native.
    assert.deepEqual(page.items.map(label), ["new native", "old native", "registry message", "agent_observation"]);
    const chronological = readAgentHistory(state, "r", "a", { limit: 10, order: "oldest" });
    assert.deepEqual(chronological.items.map(label), ["agent_observation", "registry message", "old native", "new native"]);
    assert.equal(page.hasMore, false);
    assert.equal(page.hasMore, false);
  } finally { cleanup(); }
});

test("page validation rejects zero and negative pages and keeps the limit bound", () => {
  const { state, cleanup } = fixture();
  try {
    assert.throws(() => readAgentHistory(state, "r", "a", { page: 0 }), (error: unknown) => (error as { code?: string }).code === "QUERY_PAGE_INVALID");
    assert.throws(() => readAgentHistory(state, "r", "a", { page: -1 }), (error: unknown) => (error as { code?: string }).code === "QUERY_PAGE_INVALID");
    assert.throws(() => readAgentHistory(state, "r", "a", { limit: 0 }), /QUERY_LIMIT_INVALID|limit must be 1\.\.100/);
  } finally { cleanup(); }
});
