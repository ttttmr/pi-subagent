import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { StateError } from "../src/core/state.ts";
import type { AgentRecord, AgentRuntime, OutcomeReceipt, RuntimeLifecycleEvent } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";

class FakeRuntime implements AgentRuntime {
  starts: string[] = [];
  sends: string[] = [];
  configures: { model?: { provider: string; id: string }; thinkingLevel?: string }[] = [];
  receipts: OutcomeReceipt[] = [];
  deliver = true;
  readConfirmed?: boolean;
  sendError?: string;
  startGate?: Promise<void>;
  startEntered?: () => void;
  configureGate?: Promise<void>;
  configureEntered?: () => void;
  listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
  async start(agent: AgentRecord) {
    this.starts.push(agent.agentId);
    this.startEntered?.();
    if (this.startGate) await this.startGate;
    return {
      sessionFile: agent.childSessionFile,
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
      observedAt: new Date().toISOString(),
    };
  }
  async configure(agent: AgentRecord, input: { model?: { provider: string; id: string }; thinkingLevel?: string }) {
    this.configures.push(input);
    this.configureEntered?.();
    if (this.configureGate) await this.configureGate;
    return { observedAt: new Date().toISOString(), model: input.model ?? agent.model, thinkingLevel: input.thinkingLevel ?? agent.thinkingLevel };
  }
  async send(_agent: AgentRecord, message: { messageId: string }) {
    this.sends.push(message.messageId);
    if (this.sendError) return { delivered: false, error: this.sendError };
    return { delivered: this.deliver, ...(this.readConfirmed === undefined ? {} : { readConfirmed: this.readConfirmed }) };
  }
  deliverOutcomeReceipt(receipt: OutcomeReceipt) { this.receipts.push(receipt); }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async abort() { return { accepted: true, observedAt: new Date().toISOString() }; }
  async close() { return { exited: true, observedAt: new Date().toISOString() }; }
}
function setup(makeRuntime: (agentId: string) => FakeRuntime = () => new FakeRuntime()) {
  const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const runtimes = new Map<string, FakeRuntime>();
  const manager = new AgentManager(port, { create(agent) {
    const runtime = runtimes.get(agent.agentId) ?? makeRuntime(agent.agentId);
    runtimes.set(agent.agentId, runtime);
    return runtime;
  } });
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, childSessionFile: `${agentId}.jsonl`, cwd: "/tmp" });
  return { manager, port, runtimes, create };
}

test("strict descendants can be configured while self, parent and siblings are forbidden", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a"); await create("s");
  const model = { provider: "fixture", id: "new-model" };
  const open = await manager.configure("r", "c", { model, thinkingLevel: "medium" });
  assert.deepEqual(open.agent.model, model);
  assert.equal(open.agent.thinkingLevel, "medium");
  assert.deepEqual(open.agent.lastObservation?.model, model);
  assert.equal(open.agent.lastObservation?.thinkingLevel, "medium");
  assert.equal(runtimes.get("c")?.configures.length, 1);
  manager.stop("c", "normal");
  const stopped = await manager.configure("r", "c", { thinkingLevel: "high" });
  assert.equal(stopped.agent.thinkingLevel, "high");
  assert.equal(runtimes.get("c")?.configures.length, 1, "stopped config must not touch a runtime");
  for (const target of ["r", "a", "s"]) await assert.rejects(manager.configure("a", target, { thinkingLevel: "low" }), /ACTION_FORBIDDEN/);
});

test("configuration waits for a lazy wake and is not overwritten by the old start snapshot", async () => {
  const runtimes = new Map<string, FakeRuntime>();
  const { manager, create } = setup((agentId) => {
    const runtime = new FakeRuntime();
    runtimes.set(agentId, runtime);
    return runtime;
  });
  const oldModel = { provider: "fixture", id: "old-model" };
  const newModel = { provider: "fixture", id: "new-model" };
  await manager.create({ name: "child", agentId: "c", parentAgentId: "r", cwd: "/tmp", childSessionFile: "c.jsonl", model: oldModel, thinkingLevel: "low" });
  manager.stop("c", "normal");
  const runtime = runtimes.get("c")!;
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve; });
  let started!: () => void;
  const startEntered = new Promise<void>((resolve) => { started = resolve; });
  runtime.startGate = startGate;
  runtime.startEntered = started;
  const sending = manager.send({ fromAgentId: "r", toAgentId: "c", text: "wake" });
  await startEntered;
  const configuring = manager.configure("r", "c", { model: newModel, thinkingLevel: "high" });
  releaseStart();
  await sending;
  await configuring;
  assert.deepEqual(runtime.configures, [{ model: newModel, thinkingLevel: "high" }]);
  assert.deepEqual(manager.state.getAgent("c")?.model, newModel);
  assert.equal(manager.state.getAgent("c")?.thinkingLevel, "high");
});

test("configuration aborts when close wins while native configuration is pending", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  let releaseConfigure!: () => void;
  const configureGate = new Promise<void>((resolve) => { releaseConfigure = resolve; });
  let configured!: () => void;
  const configureEntered = new Promise<void>((resolve) => { configured = resolve; });
  runtime.configureGate = configureGate;
  runtime.configureEntered = configured;
  const configuring = manager.configure("r", "a", { thinkingLevel: "high" });
  await configureEntered;
  const closing = manager.close("a");
  assert.equal(manager.state.getAgent("a")?.state, "closing");
  releaseConfigure();
  await assert.rejects(configuring, /AGENT_CLOSED/);
  await closing;
  assert.equal(manager.state.getAgent("a")?.state, "closed");
  assert.equal(manager.state.getAgent("a")?.thinkingLevel, undefined);
});

test("three-level lazy message wakes the same stopped Agent and ancestor chain without ancestor input", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  manager.stop("a", "parent_exit"); manager.stop("c", "parent_exit");
  const message = await manager.send({ fromAgentId: "r", toAgentId: "c", text: "resume" });
  assert.equal(message.status, "delivered");
  for (const id of ["a", "c"]) {
    assert.equal(manager.state.getAgent(id)?.state, "open");
    assert.equal(runtimes.get(id)?.starts.at(-1), id);
  }
  assert.equal(runtimes.get("a")?.sends.length, 0);
  assert.equal(runtimes.get("c")?.sends.length, 1);
});

test("restore reconstructs all relations without starting runtimes", async () => {
  const { create, port } = setup();
  await create("a");
  const restored = new AgentManager(port, { create() { throw new Error("restore must not spawn"); } });
  assert.equal(restored.state.getAgent("a")?.state, "stopped");
  assert.equal(restored.state.getAgent("a")?.parentAgentId, "r");
});

test("interrupt keeps the Agent and closed Agent needs explicit resume", async () => {
  const { manager, create, runtimes } = setup();
  await create("a");
  assert.equal((await manager.interrupt("r", "a")).accepted, true);
  assert.notEqual(manager.state.getAgent("a")?.state, "closed");
  await manager.close("a");
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "ordinary" }), (error: unknown) => error instanceof StateError && error.code === "AGENT_CLOSED");
  const resumed = await manager.resume("a");
  assert.equal(resumed.state, "open");
  assert.equal(resumed.activity, "idle");
  assert.equal(runtimes.get("a")?.sends.length, 0);
});

test("delivery failure is retained and is not automatically replayed", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); runtimes.get("a")!.deliver = false;
  const input = { messageId: "m", fromAgentId: "r", toAgentId: "a", text: "uncertain" };
  assert.equal((await manager.send(input)).status, "unknown");
  await assert.rejects(manager.send(input), /DUPLICATE_MESSAGE/);
});

test("queued send stays accepted until the delivered event confirms the read", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  runtime.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "r", toAgentId: "a", text: "queued" });
  assert.equal(message.status, "accepted");
  // A send receipt confirms routing and outcome; it never echoes the body back.
  assert.equal("text" in message, false);
  assert.equal(message.messageId.length > 0, true);
  runtime.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: "late" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "delivered");
});

test("queued send keeps accepted on timeout-free races and delivered is never downgraded", async () => {
  const { manager, runtimes, create } = setup();
  await create("a");
  const runtime = runtimes.get("a")!;
  runtime.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "r", toAgentId: "a", text: "queued" });
  assert.equal(message.status, "accepted");
  // Late duplicate delivery path: delivered cannot be downgraded back to accepted.
  assert.equal(manager.state.markMessageDelivery(message.messageId, "delivered").status, "delivered");
  assert.equal(manager.state.markMessageDelivery(message.messageId, "accepted").status, "delivered");
});

test("universal read receipt: sender runtime is notified once on the read upgrade", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "work item" });
  assert.equal(message.status, "accepted");
  assert.equal(runtimes.get("a")!.receipts.length, 0);
  runtimes.get("c")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: "late" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "delivered");
  assert.deepEqual(runtimes.get("a")!.receipts, [{ toAgentId: "a", peerAgentId: "c", messageId: message.messageId, outcome: "delivered", observedAt: "late", senderName: "a", peerName: "c" }]);
  // Already-delivered messages never re-notify the sender.
  runtimes.get("c")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: "later" } });
  assert.equal(runtimes.get("a")!.receipts.length, 1);
});

test("interrupt pauses the turn and keeps queued messages readable", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  // A busy recipient is what makes an accepted message a queued one.
  manager.state.markActivity("c", "tool");
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "queued" });
  assert.equal(message.status, "accepted");
  assert.equal(message.readState, "queued");
  await manager.interrupt("r", "c");
  // The turn is paused, but the native queue still holds the message: it stays
  // accepted and the sender keeps a live message instead of a dropped receipt.
  const queued = manager.state.getMessage(message.messageId);
  assert.equal(queued?.status, "accepted");
  assert.equal(runtimes.get("a")!.receipts.length, 0);
  // The interrupted agent reads it once its next turn flushes the queue.
  runtimes.get("c")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: "after-interrupt" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "delivered");
  assert.equal(runtimes.get("a")!.receipts.at(-1)?.outcome, "delivered");
});

test("close drops queued messages for a confirmed closed Agent", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "queued" });
  assert.equal(message.status, "accepted");
  await manager.close("c");
  const dropped = manager.state.getMessage(message.messageId);
  assert.equal(dropped?.status, "dropped");
  assert.equal(dropped?.error, "PI_SUBAGENT_DROPPED: reader-closed");
  assert.equal(runtimes.get("a")!.receipts.at(-1)?.outcome, "dropped");
});

test("a runtime exit drops queued messages for that recipient", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "queued" });
  runtimes.get("c")!.emit({ type: "exit", reason: "normal", observation: { observedAt: "exit" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "dropped");
  assert.equal(manager.state.getMessage(message.messageId)?.error, "PI_SUBAGENT_DROPPED: reader-exited");
  assert.equal(runtimes.get("a")!.receipts.at(-1)?.outcome, "dropped");
});

test("an interrupt does not drop a message that a later read still confirms", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "queued" });
  await manager.interrupt("r", "c");
  assert.equal(manager.state.getMessage(message.messageId)?.status, "accepted");
  // The recipient flushed the message: the read wins and the sender is notified.
  runtimes.get("c")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: "late" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "delivered");
  assert.equal(runtimes.get("a")!.receipts.at(-1)?.outcome, "delivered");
});

test("readState separates a busy queue from an idle recipient that never flushed", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  // Busy recipient: the message waits behind its current turn.
  manager.state.markActivity("c", "generating");
  assert.equal((await manager.send({ fromAgentId: "a", toAgentId: "c", text: "one" })).readState, "queued");
  // Idle recipient that still did not flush is a different, actionable signal.
  manager.state.markActivity("c", "idle");
  assert.equal((await manager.send({ fromAgentId: "a", toAgentId: "c", text: "two" })).readState, "unconfirmed");
  // A read upgrades the state, so a later look reports read instead.
  runtimes.get("c")!.readConfirmed = true;
  assert.equal((await manager.send({ fromAgentId: "a", toAgentId: "c", text: "three" })).readState, "read");
  // A rejected send is its own state, never an unconfirmed wait.
  runtimes.get("c")!.sendError = "target rejected: closed";
  assert.equal((await manager.send({ fromAgentId: "a", toAgentId: "c", text: "four" })).readState, "rejected");
});

test("status reports queued inbound separately from total messages", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  manager.state.markActivity("c", "tool");
  await manager.send({ fromAgentId: "a", toAgentId: "c", text: "waiting" });
  const status = manager.state.agentStatus("c");
  assert.equal(status.messageCount, 1);
  assert.equal(status.pendingInbound, 1);
  runtimes.get("c")!.readConfirmed = true;
  await manager.send({ fromAgentId: "a", toAgentId: "c", text: "read now" });
  const after = manager.state.agentStatus("c");
  assert.equal(after.messageCount, 2);
  assert.equal(after.pendingInbound, 1, "only the still-unread message counts as pending");
  // pendingInbound is inbound-only: a message the agent sent out is not its pending input.
  runtimes.get("a")!.readConfirmed = false;
  await manager.send({ fromAgentId: "c", toAgentId: "a", text: "report" });
  assert.equal(manager.state.getMessage(manager.state.getMessages("c").at(-1)!.messageId)?.status, "accepted", "the outbound message must stay unread for this check");
  assert.equal(manager.state.agentStatus("c").pendingInbound, 1, "an outbound unread message must not count");
  assert.equal(manager.state.agentStatus("c").messageCount, 3, "messageCount keeps counting both directions");
});

test("a rejected send is returned inline and never becomes a receipt", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.sendError = "target rejected: closed";
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "rejected" });
  assert.equal(message.status, "failed");
  assert.equal(runtimes.get("a")!.receipts.length, 0);
});

test("restore keeps definite outcomes and only flips accepted to unknown", async () => {
  const { manager, port, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  // A confirmed close makes queued input permanently undeliverable, so it drops.
  const closed = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "queued" });
  await manager.close("c");
  assert.equal(manager.state.getMessage(closed.messageId)?.status, "dropped");
  // A second message queued behind an open agent stays accepted across a restore.
  runtimes.get("a")!.readConfirmed = false;
  const accepted = await manager.send({ fromAgentId: "a", toAgentId: "a", text: "still queued" });
  assert.equal(accepted.status, "accepted");
  const restored = new AgentManager(port, { create() { throw new Error("restore must not spawn"); } });
  assert.equal(restored.state.getMessage(closed.messageId)?.status, "dropped");
  assert.equal(restored.state.getMessage(accepted.messageId)?.status, "unknown");
});

test("persistence precondition fails before create side effects", async () => {
  const port = new FakeNativeStatePort({ ready: false });
  const manager = new AgentManager(port, { create() { throw new Error("must not spawn"); } });
  await assert.rejects(manager.create({ name: "Root", parentAgentId: null, agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" }), /PERSISTENCE_UNAVAILABLE/);
  assert.equal(port.entries.length, 0);
});

test("same root owner is rejected without stale-owner takeover", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { RootOwnerLock } = await import("../src/native/root-owner.ts");
  const dir = await mkdtemp(join("/tmp", "pi-subagent-owner-"));
  const path = join(dir, "root.owner");
  const one = new RootOwnerLock(path, { pid: process.pid, rootSessionId: "root", connectionId: "one" });
  const two = new RootOwnerLock(path, { pid: process.pid, rootSessionId: "root", connectionId: "two" });
  one.acquire();
  assert.throws(() => two.acquire(), /ROOT_OWNER_CONFLICT/);
  one.release();
  const invalid = new RootOwnerLock(path, { pid: process.pid, rootSessionId: "root", get connectionId(): string { throw new Error("marker serialization failed"); } });
  assert.throws(() => invalid.acquire(), /ROOT_OWNER_WRITE_FAILED/);
  two.acquire(); two.release();
  await rm(dir, { recursive: true, force: true });
});

test("dead or replaced owner markers are reclaimed on resume", async () => {
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { RootOwnerLock } = await import("../src/native/root-owner.ts");
  const { getProcessIdentity } = await import("../src/lifecycle/process-identity.ts");
  const dir = await mkdtemp(join("/tmp", "pi-subagent-owner-stale-"));
  const path = join(dir, "root.owner");
  const marker = (pid: number, pidIdentity?: string) => `${JSON.stringify({ pid, rootSessionId: "root", connectionId: "old", pidIdentity })}\n`;
  let deadPid = 500_000;
  while (getProcessIdentity(deadPid) !== undefined) deadPid++;
  try {
    // Owner PID no longer exists: the leftover marker is reclaimed.
    await writeFile(path, marker(deadPid));
    const resumed = new RootOwnerLock(path, { pid: process.pid, rootSessionId: "root", connectionId: "new" });
    resumed.acquire();
    resumed.release();
    // A reused PID now runs a different process identity: also reclaimed.
    await writeFile(path, marker(process.pid, "identity-that-is-not-ours"));
    resumed.acquire();
    resumed.release();
    // A live owner with a matching identity still conflicts.
    await writeFile(path, marker(process.pid, getProcessIdentity(process.pid)));
    assert.throws(() => resumed.acquire(), /ROOT_OWNER_CONFLICT/);
    // Legacy markers without an identity cannot prove staleness: conflict.
    await writeFile(path, `${JSON.stringify({ pid: process.pid, rootSessionId: "root", connectionId: "old" })}\n`);
    assert.throws(() => resumed.acquire(), /ROOT_OWNER_CONFLICT/);
    // A malformed marker inside the mid-write window is left untouched.
    await writeFile(path, "{");
    assert.throws(() => resumed.acquire(), /ROOT_OWNER_CONFLICT/);
    // release removes only this generation's marker, never a swapped-in one.
    await rm(path);
    resumed.acquire();
    const foreign = `${JSON.stringify({ pid: process.pid, rootSessionId: "root", connectionId: "foreign", pidIdentity: "x" })}\n`;
    await writeFile(path, foreign);
    resumed.release();
    assert.equal(await readFile(path, "utf8"), foreign);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("readState only classifies messages whose recipient is reachable", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  // A closed recipient is rejected before any readState exists.
  await manager.close("c");
  await assert.rejects(manager.send({ fromAgentId: "a", toAgentId: "c", text: "gone" }), /AGENT_CLOSED/);
  // Every activity a live recipient can report maps to exactly one wait kind.
  runtimes.get("a")!.readConfirmed = false;
  for (const activity of ["generating", "tool", "compacting", "retrying"] as const) {
    manager.state.markActivity("a", activity);
    assert.equal((await manager.send({ fromAgentId: "r", toAgentId: "a", text: activity })).readState, "queued", `${activity} is a busy wait`);
  }
  for (const activity of ["idle", "unknown"] as const) {
    manager.state.markActivity("a", activity);
    assert.equal((await manager.send({ fromAgentId: "r", toAgentId: "a", text: activity })).readState, "unconfirmed", `${activity} is an unconfirmed wait`);
  }
});

test("an unread send reports what the recipient is busy with, to ancestors only and without arguments", async () => {
  const { manager, runtimes, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("a")!.readConfirmed = false; runtimes.get("c")!.readConfirmed = false;
  manager.state.markActivity("c", "tool", undefined, "bash: git rebase -i --secret-token=xyz");
  for (const from of ["r", "a"]) {
    const queued = await manager.send({ fromAgentId: from, toAgentId: "c", text: "are you stuck?" });
    assert.equal(queued.readState, "queued");
    assert.deepEqual(Object.keys(queued.recipient ?? {}).sort(), ["activity", "activityForMs", "state", "toolName"]);
    assert.equal(queued.recipient?.toolName, "bash");
    assert.doesNotMatch(JSON.stringify(queued), /rebase|secret/);
  }
  // Upward: a child never sees what its ancestor is running.
  manager.state.markActivity("a", "tool", undefined, "bash: cat ~/.ssh/config");
  const upward = await manager.send({ fromAgentId: "c", toAgentId: "a", text: "report" });
  assert.equal(upward.readState, "queued");
  assert.equal(upward.recipient, undefined);
  runtimes.get("c")!.readConfirmed = true;
  const read = await manager.send({ fromAgentId: "r", toAgentId: "c", text: "read" });
  assert.equal(read.recipient, undefined);
});
