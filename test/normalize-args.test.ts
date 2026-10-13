import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { StateError } from "../src/core/state.ts";
import type { AgentRecord, AgentRuntime, OutcomeReceipt, RuntimeLifecycleEvent } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { dropReplyWithinMsWithoutExpectsReply, normalizeAgentArgs } from "../src/tool-contract.ts";

class FakeRuntime implements AgentRuntime {
  starts: string[] = [];
  sends: { messageId: string; expectsReply?: boolean }[] = [];
  sendError?: string;
  listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
  async start(agent: AgentRecord) {
    this.starts.push(agent.agentId);
    return { sessionFile: agent.childSessionFile, observedAt: new Date().toISOString() };
  }
  async send(_agent: AgentRecord, message: { messageId: string; expectsReply?: boolean }) {
    this.sends.push({ messageId: message.messageId, expectsReply: message.expectsReply });
    if (this.sendError) return { delivered: false, error: this.sendError };
    return { delivered: true, readConfirmed: true };
  }
  deliverOutcomeReceipt(_receipt: OutcomeReceipt) {}
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async abort() { return { accepted: true, observedAt: new Date().toISOString() }; }
  async close() { return { exited: true, observedAt: new Date().toISOString() }; }
}
function setup() {
  const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const runtimes = new Map<string, FakeRuntime>();
  const manager = new AgentManager(port, { create(agent) {
    const runtime = runtimes.get(agent.agentId) ?? new FakeRuntime();
    runtimes.set(agent.agentId, runtime);
    return runtime;
  } });
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, childSessionFile: `${agentId}.jsonl`, cwd: "/tmp" });
  return { manager, port, runtimes, create };
}

test("normalizeAgentArgs drops omission sentinels on every tool", () => {
  const sentinels = [null, undefined, "", " ", "\t\n", "\u0000", "  \u0000  "];
  for (const sentinel of sentinels) {
    const cleaned = normalizeAgentArgs("agent_send", { agentId: "a", text: "t", delivery: sentinel, expectsReply: sentinel, replyToMessageId: sentinel, replyWithinMs: sentinel });
    assert.deepEqual(cleaned, { agentId: "a", text: "t" }, `sentinel ${JSON.stringify(sentinel)}`);
  }
});

test("normalizeAgentArgs keeps real values and required fields untouched", () => {
  const cleaned = normalizeAgentArgs("agent_send", { agentId: "a", text: "t", delivery: "steer", expectsReply: true, replyToMessageId: "m_x", replyWithinMs: 60_000 });
  assert.deepEqual(cleaned, { agentId: "a", text: "t", delivery: "steer", expectsReply: true, replyToMessageId: "m_x", replyWithinMs: 60_000 });
});

test("normalizeAgentArgs keeps replyWithinMs untouched; dropReplyWithinMsWithoutExpectsReply drops it when expectsReply is not true", () => {
  for (const expectsReply of [undefined, null, "", " ", false]) {
    const cleaned = normalizeAgentArgs("agent_send", { agentId: "a", text: "t", expectsReply, replyWithinMs: 1_800_000 });
    // normalizeAgentArgs only strips sentinels; the replyWithinMs value survives here
    // because the link to expectsReply is decided after pi's schema coercion.
    assert.equal(cleaned.replyWithinMs, 1_800_000);
    const dropped = dropReplyWithinMsWithoutExpectsReply(cleaned);
    assert.equal(dropped.replyWithinMs, undefined);
  }
  // When expectsReply is true, replyWithinMs survives both passes.
  const kept = dropReplyWithinMsWithoutExpectsReply(normalizeAgentArgs("agent_send", { agentId: "a", text: "t", expectsReply: true, replyWithinMs: 1_800_000 }));
  assert.equal(kept.replyWithinMs, 1_800_000);
});

test("normalizeAgentArgs drops empty arrays for list-typed optional fields", () => {
  for (const tool of ["agent_read", "agent_list"] as const) {
    const cleaned = normalizeAgentArgs(tool, tool === "agent_read" ? { agentId: "a", types: [] } : { states: [], excludeStates: [] });
    assert.equal("types" in cleaned || "states" in cleaned || "excludeStates" in cleaned, false, `${tool} should drop empty arrays`);
  }
});

test("normalizeAgentArgs is per-tool: agent_interrupt/close/resume have no optionals to drop", () => {
  const cleaned = normalizeAgentArgs("agent_close", { agentId: "a" });
  assert.deepEqual(cleaned, { agentId: "a" });
});

test("REPLY_TARGET_NOT_FOUND echoes the received value and points to ordinary-send escape", async () => {
  const { manager, create } = setup();
  await create("a");
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "q?", expectsReply: true });
  // Root tries to reply with a fabricated ID.
  await assert.rejects(
    manager.send({ fromAgentId: "r", toAgentId: "a", text: "here", replyToMessageId: "message_fabricated" }),
    (error: unknown) => {
      assert.ok(error instanceof StateError);
      assert.equal((error as StateError).code, "REPLY_TARGET_NOT_FOUND");
      assert.match((error as Error).message, /message_fabricated/);
      assert.match((error as Error).message, /blank string|omit replyToMessageId/);
      return true;
    },
  );
});

test("REPLY_TARGET_DIRECTION fires when the target was sent by us to someone else", async () => {
  const { manager, create } = setup();
  await create("a");
  await create("b");
  const ours = await manager.send({ fromAgentId: "r", toAgentId: "b", text: "for b", expectsReply: true });
  // a tries to reply to r about a message that was sent to b — wrong peer.
  await assert.rejects(
    manager.send({ fromAgentId: "a", toAgentId: "r", text: "reply", replyToMessageId: ours.messageId }),
    (error: unknown) => {
      assert.ok(error instanceof StateError);
      assert.equal((error as StateError).code, "REPLY_TARGET_DIRECTION");
      return true;
    },
  );
});

test("REPLY_TARGET_NOT_EXPECTED fires when target did not request a reply", async () => {
  const { manager, create } = setup();
  await create("a");
  const note = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "fyi" });
  await assert.rejects(
    manager.send({ fromAgentId: "r", toAgentId: "a", text: "ok", replyToMessageId: note.messageId }),
    (error: unknown) => {
      assert.ok(error instanceof StateError);
      assert.equal((error as StateError).code, "REPLY_TARGET_NOT_EXPECTED");
      return true;
    },
  );
});

test("a reply to the real pending request still discharges the watchdog", async () => {
  const { manager, create } = setup();
  await create("a");
  const request = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "q?", expectsReply: true });
  const reply = await manager.send({ fromAgentId: "r", toAgentId: "a", text: "answer", replyToMessageId: request.messageId });
  assert.equal(reply.status, "delivered");
  assert.equal(manager.state.getMessage(request.messageId)?.doneAt, reply.createdAt);
});

test("forced-schema call shape: all optional keys filled with omission sentinels produces a plain message", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const params = dropReplyWithinMsWithoutExpectsReply(normalizeAgentArgs("agent_send", {
    agentId: "a", text: "hi",
    delivery: " ", expectsReply: null, replyToMessageId: "", replyWithinMs: " ",
  }));
  const result = await manager.send({ fromAgentId: "r", toAgentId: params.agentId as string, text: params.text as string });
  assert.equal(result.status, "delivered");
  assert.equal(result.expectsReply, false);
  // The runtime saw a plain message with no watchdog expectations attached.
  const sent = runtimes.get("a")!.sends.at(-1)!;
  assert.equal(sent.expectsReply, false);
});
