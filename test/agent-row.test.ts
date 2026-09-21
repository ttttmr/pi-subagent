import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { decodeAgentRecord, StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { formatToolActivity } from "../src/core/tool-activity.ts";
import { agentRowText, agentWatchdogLabel } from "../src/ui/agent-row.ts";

function fixture() {
  let now = "2026-01-01T00:00:00.000Z";
  const port = new FakeNativeStatePort({ rootSessionId: "row" });
  const state = new StateCore(port, undefined, { now: () => now });
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/tmp", childSessionFile: "/tmp/root" });
  state.createAgent({ agentId: "child", name: "检查", parentAgentId: "root", cwd: "/tmp", childSessionFile: "/tmp/child", model: { provider: "test", id: "model" }, thinkingLevel: "high" });
  state.markStarted("child", { observedAt: now });
  return { state, port, advance: (time: string) => { now = time; } };
}

test("row activity clock survives metadata updates and repeated observations", () => {
  const { state, advance } = fixture();
  state.markActivity("child", "tool", undefined, "bash");
  const since = state.getAgent("child")!.activitySince;
  advance("2026-01-01T00:00:42.000Z");
  state.configureAgent("child", { thinkingLevel: "low" });
  state.markActivity("child", "tool", undefined, "bash");
  assert.equal(state.getAgent("child")!.activitySince, since);
  const row = agentRowText(state.getAgent("child")!, "检查", "└ ", 100, " · ↓2", " · WD 12m", Date.parse("2026-01-01T00:00:42.000Z"), false);
  assert.match(row, /检查 · model\/low · tool · bash · 42s · WD 12m · ↓2/);
  assert.equal(row.split("\n").length, 1);
  state.markActivity("child", "generating");
  assert.equal(state.getAgent("child")!.currentTool, undefined);
  assert.notEqual(state.getAgent("child")!.activitySince, since);
});

test("narrow rows preserve counters before model detail and history does not invent elapsed time", () => {
  const { state } = fixture();
  const agent = state.getAgent("child")!;
  const row = agentRowText(agent, "检查", "", 34, " · ↓2", " · WD 1m", Date.parse(agent.activitySince!) + 2000, false);
  assert.ok(visibleWidth(row) <= 34);
  assert.match(row, /检查.*idle · 2s · WD 1m · ↓2$/);
  assert.doesNotMatch(row, /model\/high/);
  const historical = agentRowText(agent, "检查", "", 100, "", "", Date.now(), true);
  assert.doesNotMatch(historical, / · \d+[smh]/);
});

test("tree previews cap tool details and generated text at ten characters", () => {
  const { state } = fixture();
  state.markActivity("child", "tool", undefined, "1234567890abcdefgh");
  const toolRow = agentRowText(state.getAgent("child")!, "检查", "", 400, "", "", Date.now(), false);
  assert.match(toolRow, /tool · 1234567890 ·/);
  assert.doesNotMatch(toolRow, /1234567890a/);
  state.markActivity("child", "generating");
  const generatedRow = agentRowText(state.getAgent("child")!, "检查", "", 400, "", "", Date.now(), false, "生成文本超过十个字符再");
  assert.match(generatedRow, /generating · 生成文本超过/);
  assert.doesNotMatch(generatedRow, /生成文本超过十个字符再/);
});

test("public output is bounded, ephemeral and cleared at activity boundaries", () => {
  const { state, port } = fixture();
  state.markActivity("child", "generating");
  const writes = port.readEntries().length;
  state.appendPublicText("child", "x".repeat(1024) + "visible");
  assert.equal(state.getPublicText("child")!.length, 256);
  assert.equal(port.readEntries().length, writes);
  const row = agentRowText(state.getAgent("child")!, "检查", "", 400, "", "", Date.now(), false, "1234567890abc");
  assert.match(row, /generating · 1234567890/);
  assert.doesNotMatch(row, /12345678901/);
  state.markStopped("child", "normal");
  assert.equal(state.getPublicText("child"), undefined);
});

test("tool details stay UTF-8 bounded and survive restore", () => {
  const currentTool = formatToolActivity("bash", { command: "中".repeat(100) });
  assert.ok(Buffer.byteLength(currentTool) <= 128);
  const restored = decodeAgentRecord({
    agentId: "a", name: "A", parentAgentId: null, rootSessionId: "r", childSessionFile: "/tmp/a", cwd: "/tmp",
    state: "open", activity: "tool", currentTool, createdAt: "t", updatedAt: "t",
  }, 2);
  assert.equal(restored?.currentTool, currentTool);
});

test("watchdog counts receiver requests, excludes completed requests and shows nearest deadline", () => {
  const { state } = fixture();
  const one = state.acceptMessage({ fromAgentId: "root", toAgentId: "child", text: "one", expectsReply: true, replyWithinMs: 60_000 });
  state.acceptMessage({ fromAgentId: "root", toAgentId: "child", text: "two", expectsReply: true, replyWithinMs: 120_000 });
  const now = Date.parse("2026-01-01T00:00:30.000Z");
  assert.equal(agentWatchdogLabel("root", state.getMessages(), now), "");
  assert.equal(agentWatchdogLabel("child", state.getMessages(), now), " · WD×2 30s");
  state.markMessageDone(one.messageId, "2026-01-01T00:00:30.000Z");
  assert.equal(agentWatchdogLabel("child", state.getMessages(), now), " · WD 1m");
});
