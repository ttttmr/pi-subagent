import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";
import { watchdogAlertMessage, WATCHDOG_ALERT_TYPE } from "../src/core/receipt.ts";
import { DEFAULT_REPLY_WITHIN_MS, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS } from "../src/core/types.ts";
import type { DeadlineScheduler } from "../src/core/watchdog.ts";
import type { AgentRecord, AgentRuntime, MessageRecord, RuntimeLifecycleEvent, WatchdogAlertReceipt } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";

class ManualScheduler implements DeadlineScheduler {
  nowMs = 1_000_000;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void; cancelled: boolean }>();
  now(): number { return this.nowMs; }
  schedule(fn: () => void, delayMs: number): unknown {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.nowMs + delayMs, fn, cancelled: false });
    return id;
  }
  cancel(handle: unknown): void { const task = this.tasks.get(handle as number); if (task) task.cancelled = true; }
  pending(): number { return [...this.tasks.values()].filter((task) => !task.cancelled).length; }
  advance(ms: number): void {
    this.nowMs += ms;
    for (const [id, task] of [...this.tasks]) if (!task.cancelled && task.at <= this.nowMs) { this.tasks.delete(id); task.fn(); }
  }
}

class WatchdogRuntime implements AgentRuntime {
  alerts: WatchdogAlertReceipt[] = [];
  delivered = true;
  readConfirmed?: boolean;
  readonly listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
  async start(agent: AgentRecord) { return { sessionFile: agent.childSessionFile, observedAt: "start" }; }
  async send(_agent: AgentRecord, _message: MessageRecord): Promise<{ delivered: boolean; readConfirmed?: boolean; observation?: { observedAt: string } }> {
    return { delivered: this.delivered, ...(this.readConfirmed === undefined ? {} : { readConfirmed: this.readConfirmed }) };
  }
  deliverWatchdogAlert(receipt: WatchdogAlertReceipt) { this.alerts.push(receipt); }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  async abort() { return { accepted: true, observedAt: "t" }; }
  async close() { return { exited: true, observedAt: "t" }; }
}

function setup() {
  const scheduler = new ManualScheduler();
  const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const runtimes = new Map<string, WatchdogRuntime>();
  const manager = new AgentManager(port, { create(agent) {
    const runtime = runtimes.get(agent.agentId) ?? new WatchdogRuntime();
    runtimes.set(agent.agentId, runtime);
    return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  const rootRuntime = new WatchdogRuntime();
  runtimes.set("r", rootRuntime);
  manager.setRuntime("r", rootRuntime);
  const create = (agentId: string, parentAgentId = "r") => manager.create({ name: agentId, agentId, parentAgentId, childSessionFile: `${agentId}.jsonl`, cwd: "/tmp" });
  const send = (toAgentId: string, options: { expectsReply?: boolean; replyToMessageId?: string; replyWithinMs?: number; messageId?: string } = {}) =>
    manager.send({ fromAgentId: "r", toAgentId, text: "do it", expectsReply: options.expectsReply ?? true, ...options });
  return { manager, port, runtimes, scheduler, create, send };
}

test("downward delegations get the default 20-minute bound unless overridden", async () => {
  const { manager, create, send } = setup();
  await create("a");
  const message = await send("a", { expectsReply: true });
  assert.equal(DEFAULT_REPLY_WITHIN_MS, 20 * 60_000);
  assert.equal(message.replyWithinMs, DEFAULT_REPLY_WITHIN_MS);
  const explicit = await send("a", { replyWithinMs: 3_600_000 });
  assert.equal(explicit.replyWithinMs, 3_600_000);
  assert.equal(manager.state.getMessage(message.messageId)?.replyWithinMs, DEFAULT_REPLY_WITHIN_MS);
});

test("child-to-parent reports never arm a watchdog", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a");
  const report = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "progress: still working", expectsReply: false });
  assert.equal(report.expectsReply, false);
  assert.equal(manager.state.getMessage(report.messageId)?.replyWithinMs, undefined);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("a")!.alerts, []);
});

test("a settle inside the bound does not discharge: only a reply does", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.readAt !== undefined, true);
  // The turn ends but the child may now be idle waiting on its own subagent —
  // going quiet is not a report, so the bound stays armed and still alerts.
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.match(runtimes.get("r")!.alerts[0]!.message, /no reply observed/);
});

test("a reply from the recipient discharges the bound silently", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.readAt !== undefined, true);
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "done: here is the result", replyToMessageId: message.messageId });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a progress report without replyToMessageId leaves the request watchdog armed", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const request = await send("a", { replyWithinMs: 60_000 });
  const progress = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "progress: still working", expectsReply: false });
  assert.equal(progress.replyToMessageId, undefined);
  assert.equal(manager.state.getMessage(request.messageId)?.doneAt, undefined);
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.equal(runtimes.get("r")!.alerts[0]!.messageId, request.messageId);
});

test("a reply sent before the message was read does not discharge the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.readAt, undefined);
  // 'a' reports on earlier work without having read this message: not a reply to it.
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "unrelated report", expectsReply: false });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("a turn_error after read disarms the bound; the parent is already woken", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.readAt !== undefined, true);
  runtimes.get("a")!.emit({ type: "turn_error", error: "provider exploded", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
});

test("a turn_error does not disarm a bound on a still-unread message", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  await send("a", { replyWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "turn_error", error: "provider exploded", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.match(runtimes.get("r")!.alerts[0]!.message, /still unread/);
});

test("interrupt disarms the caller's pending bounds on the interrupted agent", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  await send("a", { replyWithinMs: 60_000 });
  runtimes.get("a")!.readConfirmed = false;
  await send("a", { replyWithinMs: 60_000 });
  await manager.interrupt("r", "a");
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("interrupt keeps other downward senders' bounds armed", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a"); await create("c", "a");
  await send("a", { replyWithinMs: 60_000 });                                    // r→a bound
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", replyWithinMs: 60_000 });
  await manager.interrupt("r", "a");
  scheduler.advance(61_000);
  // r's own expectation is void, but a's downward bound on c remains active.
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, aBound.messageId);
});

test("close cancels the caller's delivered completion wait and persists it", async () => {
  const { manager, runtimes, scheduler, port, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  await manager.close("a", "r");
  const stored = manager.state.getMessage(message.messageId);
  assert.equal(stored?.status, "delivered");
  assert.equal(stored?.doneAt, undefined);
  assert.equal(stored?.completionCancelledAt, "t");
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);

  const restoredRuntimes = new Map<string, WatchdogRuntime>();
  const restored = new AgentManager(port, { create(agent) {
    const runtime = restoredRuntimes.get(agent.agentId) ?? new WatchdogRuntime();
    restoredRuntimes.set(agent.agentId, runtime); return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restoredRuntimes.set("r", rootRuntime);
  restored.setRuntime("r", rootRuntime);
  scheduler.advance(0);
  assert.equal(restored.state.getMessage(message.messageId)?.completionCancelledAt, stored?.completionCancelledAt);
  assert.deepEqual(rootRuntime.alerts, []);
});

test("close drops restored unread messages and disarms their bounds", async () => {
  const { manager, port, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.status, "accepted");
  manager.dispose();

  const restoredRuntimes = new Map<string, WatchdogRuntime>();
  const restored = new AgentManager(port, { create(agent) {
    const runtime = restoredRuntimes.get(agent.agentId) ?? new WatchdogRuntime();
    restoredRuntimes.set(agent.agentId, runtime); return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restoredRuntimes.set("r", rootRuntime);
  restored.setRuntime("r", rootRuntime);
  assert.equal(restored.state.getMessage(message.messageId)?.status, "unknown");
  await restored.close("a", "r");
  assert.equal(restored.state.getMessage(message.messageId)?.status, "dropped");
  scheduler.advance(120_000);
  assert.deepEqual(rootRuntime.alerts, []);
});

test("a turn_error disarms only the direct parent's bounds on the agent", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a"); await create("c", "a");
  await send("a", { replyWithinMs: 60_000 });                                    // r→a; a's parent is r
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", replyWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "turn_error", error: "provider exploded", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(61_000);
  // r was already woken by the turn_error notification; a's separate downward bound remains.
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, aBound.messageId);
});

test("one correlated reply discharges only its request", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const first = await send("a", { replyWithinMs: 60_000 });
  const second = await send("a", { replyWithinMs: 60_000 });
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "first done", replyToMessageId: first.messageId });
  assert.equal(manager.state.getMessage(first.messageId)?.doneAt, reply.createdAt);
  assert.equal(manager.state.getMessage(second.messageId)?.doneAt, undefined);
  scheduler.advance(120_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.equal(runtimes.get("r")!.alerts[0]!.messageId, second.messageId);
});

test("a reply discharges only bounds owned by its target", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a"); await create("c", "a");
  const rootBound = await send("a", { replyWithinMs: 60_000 });                 // r→a bound
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", expectsReply: true, replyWithinMs: 60_000 }); // a→c bound
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "report to r", replyToMessageId: rootBound.messageId });
  scheduler.advance(61_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, aBound.messageId);
});

test("a second reply does not rewrite doneAt", async () => {
  const { manager, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  const first = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "done", replyToMessageId: message.messageId });
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "more detail", expectsReply: false });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, first.createdAt);
});

test("a reply accepted before the read lands still discharges once readAt exists", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 120_000 });
  // The reply is accepted while the record is still unread — the accept-time scan
  // cannot see readAt yet, so the read's own arrival completes the check.
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "reply racing the read", replyToMessageId: message.messageId });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: new Date(scheduler.nowMs - 1_000).toISOString() } });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(240_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a reply predating the read does not discharge when the read lands", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 60_000 });
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "stale report", replyToMessageId: message.messageId });
  // The late delivered frame stamps readAt after the reply's createdAt: the reply
  // predates the read, so it cannot be the response to this delegation.
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: new Date(scheduler.nowMs + 1_000).toISOString() } });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("an unread message past its bound renews the watchdog with evidence", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 60_000 });
  assert.equal(message.status, "accepted");
  const expiredDeadlineAt = manager.state.getMessage(message.messageId)!.replyDueAt;
  scheduler.advance(61_000);
  const alerts = runtimes.get("r")!.alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.alertKind, "overdue");
  assert.equal(alerts[0]!.alertCount, 1);
  assert.equal(alerts[0]!.toAgentId, "r");
  assert.equal(alerts[0]!.childAgentId, "a");
  assert.equal(alerts[0]!.messageId, message.messageId);
  assert.equal(alerts[0]!.replyDueAt, expiredDeadlineAt);
  assert.equal(alerts[0]!.readAt, undefined);
  assert.match(alerts[0]!.message, /still unread/);
  assert.equal(manager.state.getMessage(message.messageId)?.replyAlertedAt !== undefined, true);
  assert.notEqual(manager.state.getMessage(message.messageId)?.replyDueAt, expiredDeadlineAt);
  // The expired watchdog is copied forward instead of disappearing.
  scheduler.advance(600_000);
  assert.equal(runtimes.get("r")!.alerts.length, 2);
  assert.equal(runtimes.get("r")!.alerts[1]!.messageId, message.messageId);
  assert.equal(runtimes.get("r")!.alerts[1]!.alertCount, 2);
});

test("a read but unsettled message alerts with read evidence and recipient state", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "activity", activity: "tool", observation: { observedAt: "t" } });
  scheduler.advance(61_000);
  const alert = runtimes.get("r")!.alerts[0]!;
  assert.equal(alert.alertKind, "overdue");
  assert.equal(alert.readAt, manager.state.getMessage(message.messageId)?.readAt);
  assert.equal(alert.activity, "tool");
  assert.equal(alert.agentState, "open");
  assert.match(alert.message, /no reply observed/);
});

test("terminal outcomes disarm the deadline: dropped messages never alert", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "dropped");
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("the alert goes to the message sender, not the tree root", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", replyWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.toAgentId, "a");
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a late read followed by a reply still discharges the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { replyWithinMs: 120_000 });
  // The queued message is read late; the reply afterwards still counts.
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "late but done", replyToMessageId: message.messageId });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(240_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("an alert stays truthful when the reply arrives after it fired", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { replyWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  // The report lands late: doneAt records it instead of pretending it never came.
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "sorry, took longer", replyToMessageId: message.messageId });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  assert.equal(manager.state.getMessage(message.messageId)?.replyAlertedAt !== undefined, true);
  scheduler.advance(120_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("an alert with no sender runtime stays unalerted and lands on later registration", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a"); await create("c", "a");
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "delegate", replyWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
  scheduler.advance(61_000); // deadline passes while sender 'a' has no runtime
  assert.equal(manager.state.getMessage(message.messageId)?.replyAlertedAt, undefined);
  // Sender comes back (resume registers a runtime); the re-arm fires the expired bound.
  // Recipient 'c' was also stopped with its parent, so the bound renews but the alert is held.
  const revived = new WatchdogRuntime();
  manager.setRuntime("a", revived);
  scheduler.advance(0);
  assert.equal(revived.alerts.length, 0, "recipient still down — bound renews without alert");
  // Resume 'c': once open again the next due cycle delivers the alert normally.
  await manager.resume("c");
  assert.equal(manager.state.getAgent("c")?.state, "open");
  scheduler.advance(61_000);
  assert.equal(revived.alerts.length, 1);
  assert.equal(revived.alerts[0]!.toAgentId, "a");
  assert.equal(revived.alerts[0]!.childAgentId, "c");
});

test("dispose disarms armed deadlines", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  await send("a", { replyWithinMs: 60_000 });
  assert.equal(scheduler.pending(), 1);
  manager.dispose();
  assert.equal(scheduler.pending(), 0);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("bounds outside 1min–24h are rejected before a message exists", async () => {
  const { manager, create } = setup();
  await create("a");
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", replyWithinMs: REPLY_WITHIN_MIN_MS - 1 }), /WATCHDOG_BUDGET_INVALID/);
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", replyWithinMs: REPLY_WITHIN_MAX_MS + 1 }), /WATCHDOG_BUDGET_INVALID/);
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", replyWithinMs: 90_000.5 }), /WATCHDOG_BUDGET_INVALID/);
});

test("restore collapses superseded legacy edge watchdogs without ghost alerts", () => {
  const scheduler = new ManualScheduler();
  const port = new FakeNativeStatePort({ rootSessionId: "root-session" });
  const now = new Date(scheduler.nowMs).toISOString();
  const due = new Date(scheduler.nowMs + 60_000).toISOString();
  port.append("agent", { agentId: "r", name: "Root", parentAgentId: null, rootSessionId: "root-session", childSessionFile: "root.jsonl", cwd: "/tmp", state: "open", activity: "idle", createdAt: now, updatedAt: now }, 1);
  port.append("agent", { agentId: "a", name: "Child", parentAgentId: "r", rootSessionId: "root-session", childSessionFile: "a.jsonl", cwd: "/tmp", state: "open", activity: "idle", createdAt: now, updatedAt: now }, 2);
  const legacyMessage = (messageId: string) => ({ messageId, fromAgentId: "r", toAgentId: "a", text: messageId, delivery: "followUp" as const, status: "delivered" as const, createdAt: now, updatedAt: now, readAt: now, doneWithinMs: 60_000, deadlineAt: due });
  port.append("message", legacyMessage("m1"), 3);
  port.append("message", legacyMessage("m2"), 4);
  const restored = new AgentManager(port, { create() { return new WatchdogRuntime(); } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restored.setRuntime("r", rootRuntime);
  scheduler.advance(61_000);
  // Restore marks the child stopped (no live runtime): the bound renews but no alert lands.
  // markReplyRenewed only pushes replyDueAt forward — replyAlertedAt/replyAlertCount stay unset
  // because no alert was actually delivered.
  assert.deepEqual(rootRuntime.alerts.map((alert) => alert.messageId), []);
  const m1After = restored.state.getMessage("m1")!;
  const m2After = restored.state.getMessage("m2")!;
  assert.equal(m1After.replyAlertedAt, undefined);
  assert.equal(m2After.replyAlertedAt, undefined);
  assert.equal(m2After.replyAlertCount, undefined);
  assert.ok(Date.parse(m2After.replyDueAt!) > Date.parse(m2After.createdAt));
});

test("restore keeps every request watchdog independently and renews it", async () => {
  const { manager, port, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const superseded = await send("a", { replyWithinMs: 60_000 });
  const latest = await send("a", { replyWithinMs: 600_000 });
  manager.dispose();

  const restoredRuntimes = new Map<string, WatchdogRuntime>();
  const restored = new AgentManager(port, { create(agent) {
    const runtime = restoredRuntimes.get(agent.agentId) ?? new WatchdogRuntime();
    restoredRuntimes.set(agent.agentId, runtime); return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restoredRuntimes.set("r", rootRuntime);
  restored.setRuntime("r", rootRuntime);
  scheduler.advance(61_000);
  // The recipient agent is stopped across the restore, so the due cycles renew
  // the bounds but no alert reaches the sender until the recipient is open again.
  // markReplyRenewed pushes replyDueAt forward without touching replyAlertedAt/replyAlertCount.
  assert.equal(rootRuntime.alerts.filter((alert) => alert.messageId === superseded.messageId).length, 0);
  assert.equal(rootRuntime.alerts.filter((alert) => alert.messageId === latest.messageId).length, 0);
  const supersededAfter = restored.state.getMessage(superseded.messageId)!;
  assert.equal(supersededAfter.replyAlertedAt, undefined);
  assert.equal(supersededAfter.replyAlertCount, undefined);
  assert.ok(Date.parse(supersededAfter.replyDueAt!) > Date.parse(supersededAfter.createdAt));
  scheduler.advance(539_000); // both request watchdogs remain independent through restore
  // `latest` was not yet due at 61s; its first due cycle at 600s renews once, still no alert.
  const latestBeforeResume = restored.state.getMessage(latest.messageId)!;
  assert.equal(latestBeforeResume.replyAlertedAt, undefined);
  assert.equal(latestBeforeResume.replyAlertCount, undefined);
  // Wake 'a' back up: the next due cycle now delivers the alert normally.
  await restored.resume("a");
  assert.equal(restored.state.getAgent("a")?.state, "open");
  scheduler.advance(600_000);
  const latestAlerts = rootRuntime.alerts.filter((alert) => alert.messageId === latest.messageId);
  assert.equal(latestAlerts.length, 1);
  assert.equal(latestAlerts[0]!.alertCount, 1);
});

test("a new message gets its own request watchdog", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const first = await send("a", { replyWithinMs: 60_000 });
  const second = await send("a", { replyWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 2);
  assert.deepEqual(new Set(runtimes.get("r")!.alerts.map((alert) => alert.messageId)), new Set([first.messageId, second.messageId]));
  assert.equal(manager.state.getMessage(first.messageId)?.replyAlertedAt !== undefined, true);
  assert.equal(manager.state.getMessage(second.messageId)?.replyAlertedAt !== undefined, true);
  scheduler.advance(60_000);
  const firstAlerts = runtimes.get("r")!.alerts.filter((alert) => alert.messageId === first.messageId);
  const secondAlerts = runtimes.get("r")!.alerts.filter((alert) => alert.messageId === second.messageId);
  assert.equal(firstAlerts[1]!.alertCount, 2);
  assert.equal(secondAlerts[1]!.alertCount, 2);
});

test("different senders keep independent watchdogs for the same target", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a");
  await create("b", "a");
  runtimes.get("b")!.readConfirmed = false;
  const fromRoot = await manager.send({ fromAgentId: "r", toAgentId: "b", text: "root task", replyWithinMs: 60_000 });
  const fromParent = await manager.send({ fromAgentId: "a", toAgentId: "b", text: "parent task", replyWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.equal(runtimes.get("r")!.alerts[0]!.messageId, fromRoot.messageId);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, fromParent.messageId);
});

test("watchdog_alert bridge envelope and receipt preserve evidence fields", () => {
  const receipt: WatchdogAlertReceipt = {
    toAgentId: "r", childAgentId: "a", childName: "a", alertKind: "overdue",
    message: "Agent did not reply within 30min: a (a) · message m1 · still unread (queued) · activity: tool, state: open · inspect with agent_status / agent_read",
    messageId: "m1", alertCount: 2, replyDueAt: "d", waitedMs: 1_800_000, activity: "tool", agentState: "open", observedAt: "t",
  };
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt }), true);
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt, alertKind: "stalled" }), false);
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt, waitedMs: -1 }), false);
  const { content, details } = watchdogAlertMessage(receipt);
  assert.match(content, /did not reply within 30min/);
  assert.equal(details.alertKind, "overdue");
  assert.equal(details.messageId, "m1");
  assert.equal(details.alertCount, 2);
  assert.equal(WATCHDOG_ALERT_TYPE, "pi-subagent-watchdog");
});
