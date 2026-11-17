import assert from "node:assert/strict";
import { test } from "node:test";
import { agentExecutionObservation } from "../src/core/agent-observation.ts";
import { pendingReplyRequests } from "../src/core/watchdog.ts";
import { AGENT_ACTIVITIES, type AgentActivity, type MessageRecord } from "../src/core/types.ts";
import { agentActive, agentStateColor, agentStateLabel } from "../src/ui/agent-format.ts";

for (const state of ["starting", "closing", "stopped", "closed", "unknown"] as const) {
  test(`shared observation gives ${state} lifecycle precedence over stale activity`, () => {
    for (const activity of AGENT_ACTIVITIES) {
      const active = state === "starting" || state === "closing";
      assert.deepEqual(agentExecutionObservation(state, activity), { label: state, active, status: state });
      assert.equal(agentStateLabel(state, activity), state);
      assert.equal(agentActive(state, activity), active);
    }
  });
}

const openActivities: Array<[AgentActivity, "active" | "idle" | "unknown", "accent" | "muted" | "warning"]> = [
  ["generating", "active", "accent"], ["tool", "active", "accent"],
  ["compacting", "active", "accent"], ["retrying", "active", "warning"],
  ["idle", "idle", "muted"], ["unknown", "unknown", "warning"],
];
for (const [activity, status, color] of openActivities) {
  test(`TUI and RPC share the open/${activity} execution observation`, () => {
    assert.deepEqual(agentExecutionObservation("open", activity), { label: activity, active: status === "active", status });
    assert.equal(agentStateLabel("open", activity), activity);
    assert.equal(agentActive("open", activity), status === "active");
    assert.equal(agentStateColor("open", activity), color);
  });
}

test("observation leaves unknown display values raw while TUI sanitizes them", () => {
  assert.deepEqual(agentExecutionObservation("open"), { label: "open", active: false, status: "unknown" });
  const raw = "\x1b[31mgenerating\x1b[0m";
  assert.deepEqual(agentExecutionObservation(raw), { label: raw, active: false, status: "unknown" });
  assert.equal(agentStateLabel(raw), "generating");
  assert.equal(agentActive(raw), true);
  assert.equal(agentExecutionObservation("open", "unrecognized").status, "unknown");
});

function request(messageId: string, fields: Partial<MessageRecord> = {}): MessageRecord {
  return {
    messageId, fromAgentId: "root", toAgentId: "child", text: "work", delivery: "followUp", status: "delivered",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    expectsReply: true, replyWithinMs: 60_000, ...fields,
  };
}

test("shared reply projection excludes terminal requests and inbound peer mirrors", () => {
  const messages = [
    request("accepted", { status: "accepted" }), request("delivered"), request("unknown", { status: "unknown" }),
    request("done", { doneAt: "done" }), request("cancelled", { completionCancelledAt: "cancelled" }),
    request("dropped", { status: "dropped" }), request("failed", { status: "failed" }),
    request("progress", { expectsReply: false }), request("invalid-date", { createdAt: "invalid" }),
    request("inbound", { peer: { agentId: "peer", rootSessionId: "peer-session", direction: "inbound" } }),
    request("outbound", { peer: { agentId: "peer", rootSessionId: "peer-session", direction: "outbound" } }),
  ];
  const before = structuredClone(messages);
  const projected = pendingReplyRequests(messages);
  assert.deepEqual(projected.map(({ message }) => message.messageId), ["accepted", "delivered", "unknown", "outbound"]);
  assert.ok(projected.every(({ dueAt }) => dueAt === Date.parse("2026-01-01T00:01:00.000Z")));
  assert.deepEqual(messages, before, "presentation must not change persisted messages");
});

test("shared reply projection collapses legacy edges before checking completion", () => {
  const messages = [
    request("legacy-old", { legacyWatchdog: true }),
    request("legacy-new-done", { legacyWatchdog: true, doneAt: "done" }),
    request("current-one"), request("current-two"),
    request("upward", { fromAgentId: "child", toAgentId: "root", legacyWatchdog: true }),
  ];
  assert.deepEqual(pendingReplyRequests(messages).map(({ message }) => message.messageId), ["current-one", "current-two", "upward"]);
});

test("shared reply projection keeps overdue requests and uses their renewed deadline", () => {
  const [projected] = pendingReplyRequests([request("renewed", { replyDueAt: "2026-01-01T00:05:00.000Z" })]);
  assert.equal(projected?.dueAt, Date.parse("2026-01-01T00:05:00.000Z"));
});
