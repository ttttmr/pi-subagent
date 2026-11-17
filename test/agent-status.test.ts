import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StateCore } from "../src/core/state.ts";
import type { AgentActivity } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { AgentStatusController } from "../src/ui/agent-status.ts";

function fixture() {
  const state = new StateCore(new FakeNativeStatePort({ rootSessionId: "status-test" }));
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/project", childSessionFile: "root.jsonl" });
  const child = (agentId: string, parentAgentId = "root") => state.createAgent({ agentId, name: agentId, parentAgentId, cwd: "/project", childSessionFile: `${agentId}.jsonl` });
  const calls: Array<{ key: string; text: string | undefined }> = [];
  const ctx = { mode: "rpc", ui: { setStatus(key: string, text: string | undefined) { calls.push({ key, text }); } } } as unknown as ExtensionContext;
  const controller = new AgentStatusController();
  const latest = () => calls.at(-1)?.text;
  return { state, child, ctx, controller, calls, latest };
}

test("RPC agent status hides a lone root and closed children, but includes nested agents", () => {
  const { state, child, ctx, controller, calls, latest } = fixture();
  controller.attach(ctx, state, "root", false);
  assert.deepEqual(calls, [{ key: "pi-subagent", text: undefined }]);
  controller.dispose();
  child("a"); state.markStarted("a", { observedAt: "now" });
  child("nested", "a"); state.markStarted("nested", { observedAt: "now" });
  child("closed"); state.markClosed("closed");
  state.markActivity("root", "generating");
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 2 idle");
  controller.dispose();
});

for (const activity of ["generating", "tool", "compacting", "retrying"] satisfies AgentActivity[]) {
  test(`RPC agent status counts ${activity} as active, not completed work`, () => {
    const { state, child, ctx, controller, latest } = fixture();
    child("a"); state.markStarted("a", { observedAt: "now" }); state.markActivity("a", activity);
    controller.attach(ctx, state, "root", false);
    assert.equal(latest(), "Agents: 1 active");
    controller.dispose();
  });
}

test("RPC agent status expands mixed states and returns to shorthand when states converge", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, child, ctx, controller, latest } = fixture();
  for (const agentId of ["a", "b"]) {
    child(agentId); state.markStarted(agentId, { observedAt: "now" });
    state.markActivity(agentId, "generating");
  }
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 2 active");
  state.markActivity("b", "idle"); t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 2 total (1 active, 1 idle)");
  state.markActivity("a", "idle"); t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 2 idle");
  controller.dispose();
});

test("RPC agent status preserves starting, closing, stopped and unknown lifecycle states", () => {
  const { state, child, ctx, controller, latest } = fixture();
  child("starting");
  child("closing"); state.beginClose("closing");
  child("stopped"); state.markStopped("stopped", "normal");
  child("unknown"); state.markCloseUnconfirmed("unknown");
  child("unknown-activity"); state.markStarted("unknown-activity", { observedAt: "now" }); state.markActivity("unknown-activity", "unknown");
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 5 total (1 starting, 1 closing, 1 stopped, 2 unknown)");
  controller.dispose();
});

test("RPC agent status labels retained errors as recorded evidence without exposing payloads", () => {
  const { state, child, ctx, controller, latest } = fixture();
  child("a"); state.markStarted("a", { observedAt: "now" });
  state.markTurnError("a", "secret provider error");
  state.markRuntimeFault("a", { code: "SECRET_FAULT", phase: "process", message: "secret runtime message", observedAt: "now" });
  state.markActivity("a", "generating");
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 1 active | Error history: 1 agent");
  controller.dispose();
});

test("RPC agent status separates mixed agent counts, reply requests and error history", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, child, ctx, controller, latest } = fixture();
  for (const agentId of ["a", "b", "c"]) {
    child(agentId); state.markStarted(agentId, { observedAt: "now" });
  }
  state.markActivity("a", "generating");
  state.markActivity("b", "tool");
  const request = state.acceptMessage({ fromAgentId: "root", toAgentId: "a", text: "work", expectsReply: true, replyWithinMs: 60_000 });
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 3 total (2 active, 1 idle) | Replies: 1 pending");
  state.markTurnError("a", "retained error");
  state.markTurnError("c", "retained error");
  t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 3 total (1 active, 2 idle) | Replies: 1 pending | Error history: 2 agents");
  state.markMessageDone(request.messageId, "now");
  t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 3 total (1 active, 2 idle) | Error history: 2 agents");
  controller.dispose();
});

test("RPC agent status counts pending reply requests in either direction, not agents or peers", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, child, ctx, controller, latest } = fixture();
  child("a"); state.markStarted("a", { observedAt: "now" });
  child("nested", "a"); state.markStarted("nested", { observedAt: "now" });
  child("closed"); state.markClosed("closed");
  const request = (fromAgentId: string, toAgentId: string) => state.acceptMessage({ fromAgentId, toAgentId, text: "work", expectsReply: true, replyWithinMs: 60_000 });
  const down = request("root", "a"), up = request("a", "root"), nested = request("a", "nested");
  const done = request("root", "a"); state.markMessageDone(done.messageId, "now");
  const cancelled = request("root", "a"); state.markMessageCompletionCancelled(cancelled.messageId, "now");
  const failed = request("root", "a"); state.markMessageDelivery(failed.messageId, "failed", "failed");
  state.acceptMessage({ fromAgentId: "root", toAgentId: "a", text: "progress" });
  state.acceptPeerOutbound({ fromAgentId: "root", peer: { agentId: "peer-agent", rootSessionId: "peer-session" }, text: "peer work", expectsReply: true, replyWithinMs: 60_000 });
  controller.attach(ctx, state, "root", false);
  assert.equal(latest(), "Agents: 2 idle | Replies: 3 pending");
  state.markMessageDone(down.messageId, "now");
  state.markMessageDone(up.messageId, "now");
  state.markMessageDone(nested.messageId, "now");
  t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 2 idle");
  controller.dispose();
});

test("RPC agent status coalesces background updates, deduplicates unchanged summaries and clears the last child", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { state, child, ctx, controller, calls, latest } = fixture();
  controller.attach(ctx, state, "root", false);
  child("a"); state.markStarted("a", { observedAt: "now" }); state.markActivity("a", "generating");
  assert.equal(calls.length, 1);
  t.mock.timers.tick(40);
  assert.equal(calls.length, 2); assert.equal(latest(), "Agents: 1 active");
  state.markActivity("a", "tool", undefined, "bash secret command");
  state.markActivity("root", "tool");
  t.mock.timers.tick(40);
  assert.equal(calls.length, 2);
  state.markActivity("a", "idle"); t.mock.timers.tick(40);
  assert.equal(latest(), "Agents: 1 idle");
  state.markClosed("a"); t.mock.timers.tick(40);
  assert.equal(latest(), undefined);
  controller.dispose();
});

test("RPC agent status reattach cancels old updates and subscriptions, then restores the new snapshot", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const old = fixture(), next = fixture();
  old.child("old"); old.state.markStarted("old", { observedAt: "now" });
  old.controller.attach(old.ctx, old.state, "root", false);
  old.state.markActivity("old", "generating");
  next.child("new"); next.state.markStopped("new", "normal");
  old.controller.attach(next.ctx, next.state, "root", false);
  assert.equal(old.latest(), undefined);
  assert.equal(next.latest(), "Agents: 1 stopped");
  const oldCount = old.calls.length, nextCount = next.calls.length;
  old.child("late"); t.mock.timers.tick(100);
  assert.equal(old.calls.length, oldCount); assert.equal(next.calls.length, nextCount);
  next.state.markStarted("new", { observedAt: "now" });
  old.controller.dispose();
  assert.equal(next.latest(), undefined);
  const disposedCount = next.calls.length;
  next.state.markActivity("new", "tool"); t.mock.timers.tick(100);
  assert.equal(next.calls.length, disposedCount);
  old.controller.dispose();
  assert.equal(next.calls.length, disposedCount);
});

test("RPC agent status never accesses UI in TUI, print, JSON or historical views", () => {
  const { state, child, controller } = fixture(); child("a");
  for (const [mode, historical] of [["tui", false], ["print", false], ["json", false], ["rpc", true]] as const) {
    const ctx = { mode, ui: new Proxy({}, { get() { throw new Error("unsupported UI accessed"); } }) } as unknown as ExtensionContext;
    controller.attach(ctx, state, "root", historical);
    state.markStopped("a", "normal");
    controller.dispose();
  }
});

test("RPC agent status clears an unavailable registry without subscribing", () => {
  const { ctx, controller, calls } = fixture();
  controller.attach(ctx, undefined, "", false);
  assert.deepEqual(calls, [{ key: "pi-subagent", text: undefined }]);
  controller.dispose();
});
