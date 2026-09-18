import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { readAgentHistory } from "../src/native/agent-history.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-tail-"));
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

test("tail returns the newest items in chronological order without paging from the start", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      entry("1", "oldest", "2026-09-18T03:00:00Z"),
      entry("2", "mid", "2026-09-18T04:00:00Z"),
      entry("3", "newest", "2026-09-18T05:00:00Z"),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const page = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 2, tail: true });
    assert.deepEqual(page.items.map((item) => item.text), ["mid", "newest"]);
    assert.equal(page.hasMore, false);
    // The returned cursor resumes forward watching from after the newest shown item.
    appendFileSync(path, JSON.stringify(entry("4", "later", "2026-09-18T06:00:00Z")) + "\n");
    const next = readAgentHistory(state, "r", "a", { types: ["assistant"], cursor: page.nextCursor });
    assert.deepEqual(next.items.map((item) => item.text), ["later"]);
    assert.equal(next.hasMore, false);
  } finally { cleanup(); }
});

test("tail honours the type filter and returns the last matching items, not the last raw items", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      entry("1", "first assistant", "2026-09-18T03:00:00Z"),
      { type: "message", id: "2", timestamp: "2026-09-18T04:00:00Z", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "output" }] } },
      entry("3", "second assistant", "2026-09-18T05:00:00Z"),
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    const page = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 10, tail: true });
    assert.deepEqual(page.items.map((item) => item.text), ["first assistant", "second assistant"]);
    const bounded = readAgentHistory(state, "r", "a", { types: ["assistant"], limit: 1, tail: true });
    assert.deepEqual(bounded.items.map((item) => item.text), ["second assistant"]);
    // After a tail read the cursor watches forward from the newest shown item;
    // older unshown items count as seen, so hasMore means "newer than this" only.
    assert.equal(bounded.hasMore, false);
    appendFileSync(path, JSON.stringify(entry("4", "appended assistant", "2026-09-18T06:00:00Z")) + "\n");
    const next = readAgentHistory(state, "r", "a", { types: ["assistant"], cursor: bounded.nextCursor });
    assert.deepEqual(next.items.map((item) => item.text), ["appended assistant"]);
  } finally { cleanup(); }
});

test("tail interleaves the registry and native streams by timestamp and keeps root-first ties", () => {
  const { state, path, cleanup } = fixture();
  try {
    writeFileSync(path, [
      { type: "session", id: "s" },
      { ...entry("1", "old native", "2026-09-18T03:00:00Z") },
      { ...entry("2", "new native", "2026-09-18T05:00:00Z") },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
    // Registry items carry no timestamp in the fake port, so they tie as oldest.
    state.acceptMessage({ messageId: "m1", fromAgentId: "r", toAgentId: "a", text: "registry message" });
    const page = readAgentHistory(state, "r", "a", { limit: 2, tail: true });
    // Output is chronological ascending; the older registry message falls outside the window.
    assert.deepEqual(page.items.map((item) => item.type === "agent_message" ? item.text : item.text), ["old native", "new native"]);
    assert.equal(page.items.length, 2);
    assert.equal(page.hasMore, true);
  } finally { cleanup(); }
});

test("tail cannot resume from a cursor and validates the limit", () => {
  const { state, cleanup } = fixture();
  try {
    assert.throws(() => readAgentHistory(state, "r", "a", { tail: true, cursor: "abc" }), (error: unknown) => (error as { code?: string }).code === "CURSOR_INVALID");
    assert.throws(() => readAgentHistory(state, "r", "a", { tail: true, limit: 0 }), /QUERY_LIMIT_INVALID|limit must be 1\.\.100/);
  } finally { cleanup(); }
});
