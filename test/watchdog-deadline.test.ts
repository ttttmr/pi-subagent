import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";
import { watchdogAlertMessage, WATCHDOG_ALERT_TYPE } from "../src/core/receipt.ts";
import { DEFAULT_DONE_WITHIN_MS, DONE_WITHIN_MAX_MS, DONE_WITHIN_MIN_MS } from "../src/core/types.ts";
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
  const send = (toAgentId: string, options: { doneWithinMs?: number; messageId?: string } = {}) =>
    manager.send({ fromAgentId: "r", toAgentId, text: "do it", ...options });
  return { manager, port, runtimes, scheduler, create, send };
}

test("downward delegations get the default 30-minute bound unless overridden", async () => {
  const { manager, create, send } = setup();
  await create("a");
  const message = await send("a");
  assert.equal(message.doneWithinMs, DEFAULT_DONE_WITHIN_MS);
  const explicit = await send("a", { doneWithinMs: 3_600_000 });
  assert.equal(explicit.doneWithinMs, 3_600_000);
  assert.equal(manager.state.getMessage(message.messageId)?.doneWithinMs, DEFAULT_DONE_WITHIN_MS);
});

test("child-to-parent reports never arm a watchdog", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a");
  const report = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "DONE: finished", doneWithinMs: 60_000 });
  assert.equal(report.doneWithinMs, undefined);
  assert.equal(manager.state.getMessage(report.messageId)?.doneWithinMs, undefined);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("a")!.alerts, []);
});

test("a settle inside the bound does not discharge: only a reply does", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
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
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(message.readAt !== undefined, true);
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "done: here is the result" });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a reply sent before the message was read does not discharge the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(message.readAt, undefined);
  // 'a' reports on earlier work without having read this message: not a reply to it.
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "unrelated report" });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, undefined);
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("a turn_error after read disarms the bound; the parent is already woken", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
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
  await send("a", { doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "turn_error", error: "provider exploded", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.match(runtimes.get("r")!.alerts[0]!.message, /still unread/);
});

test("interrupt disarms the caller's pending bounds on the interrupted agent", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  await send("a", { doneWithinMs: 60_000 });
  runtimes.get("a")!.readConfirmed = false;
  await send("a", { doneWithinMs: 60_000 });
  await manager.interrupt("r", "a");
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("interrupt keeps other downward senders' bounds armed", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a"); await create("c", "a");
  await send("a", { doneWithinMs: 60_000 });                                    // r→a bound
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", doneWithinMs: 60_000 });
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
  const message = await send("a", { doneWithinMs: 60_000 });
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
  const message = await send("a", { doneWithinMs: 60_000 });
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
  await send("a", { doneWithinMs: 60_000 });                                    // r→a; a's parent is r
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "turn_error", error: "provider exploded", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(61_000);
  // r was already woken by the turn_error notification; a's separate downward bound remains.
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, aBound.messageId);
});

test("one reply discharges every eligible pending bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const first = await send("a", { doneWithinMs: 60_000 });
  const second = await send("a", { doneWithinMs: 60_000 });
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "both done" });
  assert.equal(manager.state.getMessage(first.messageId)?.doneAt, reply.createdAt);
  assert.equal(manager.state.getMessage(second.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a reply discharges only bounds owned by its target", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a"); await create("c", "a");
  await send("a", { doneWithinMs: 60_000 });                                    // r→a bound
  const aBound = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", doneWithinMs: 60_000 }); // a→c bound
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "report to r" });
  scheduler.advance(61_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.messageId, aBound.messageId);
});

test("a second reply does not rewrite doneAt", async () => {
  const { manager, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
  const first = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "done" });
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "more detail" });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, first.createdAt);
});

test("a reply accepted before the read lands still discharges once readAt exists", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 120_000 });
  // The reply is accepted while the record is still unread — the accept-time scan
  // cannot see readAt yet, so the read's own arrival completes the check.
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "reply racing the read" });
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
  const message = await send("a", { doneWithinMs: 60_000 });
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "stale report" });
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
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(message.status, "accepted");
  const expiredDeadlineAt = manager.state.getMessage(message.messageId)!.deadlineAt;
  scheduler.advance(61_000);
  const alerts = runtimes.get("r")!.alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.alertKind, "overdue");
  assert.equal(alerts[0]!.alertCount, 1);
  assert.equal(alerts[0]!.toAgentId, "r");
  assert.equal(alerts[0]!.childAgentId, "a");
  assert.equal(alerts[0]!.messageId, message.messageId);
  assert.equal(alerts[0]!.deadlineAt, expiredDeadlineAt);
  assert.equal(alerts[0]!.readAt, undefined);
  assert.match(alerts[0]!.message, /still unread/);
  assert.equal(manager.state.getMessage(message.messageId)?.deadlineAlertedAt !== undefined, true);
  assert.notEqual(manager.state.getMessage(message.messageId)?.deadlineAt, expiredDeadlineAt);
  // The expired watchdog is copied forward instead of disappearing.
  scheduler.advance(600_000);
  assert.equal(runtimes.get("r")!.alerts.length, 2);
  assert.equal(runtimes.get("r")!.alerts[1]!.messageId, message.messageId);
  assert.equal(runtimes.get("r")!.alerts[1]!.alertCount, 2);
});

test("a read but unsettled message alerts with read evidence and recipient state", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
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
  const message = await send("a", { doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
  assert.equal(manager.state.getMessage(message.messageId)?.status, "dropped");
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("the alert goes to the message sender, not the tree root", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a"); await create("c", "a");
  runtimes.get("c")!.readConfirmed = false;
  await manager.send({ fromAgentId: "a", toAgentId: "c", text: "do it", doneWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("a")!.alerts.length, 1);
  assert.equal(runtimes.get("a")!.alerts[0]!.toAgentId, "a");
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("a late read followed by a reply still discharges the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 120_000 });
  // The queued message is read late; the reply afterwards still counts.
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "late but done" });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  scheduler.advance(240_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("an alert stays truthful when the reply arrives after it fired", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  // The report lands late: doneAt records it instead of pretending it never came.
  const reply = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "sorry, took longer" });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, reply.createdAt);
  assert.equal(manager.state.getMessage(message.messageId)?.deadlineAlertedAt !== undefined, true);
  scheduler.advance(120_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("an alert with no sender runtime stays unalerted and lands on later registration", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a"); await create("c", "a");
  const message = await manager.send({ fromAgentId: "a", toAgentId: "c", text: "delegate", doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
  scheduler.advance(61_000); // deadline passes while sender 'a' has no runtime
  assert.equal(manager.state.getMessage(message.messageId)?.deadlineAlertedAt, undefined);
  // Sender comes back (resume registers a runtime); the re-arm fires the expired bound.
  const revived = new WatchdogRuntime();
  manager.setRuntime("a", revived);
  scheduler.advance(0);
  assert.equal(revived.alerts.length, 1);
  assert.equal(revived.alerts[0]!.toAgentId, "a");
});

test("dispose disarms armed deadlines", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  await send("a", { doneWithinMs: 60_000 });
  assert.equal(scheduler.pending(), 1);
  manager.dispose();
  assert.equal(scheduler.pending(), 0);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("bounds outside 1min–24h are rejected before a message exists", async () => {
  const { manager, create } = setup();
  await create("a");
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", doneWithinMs: DONE_WITHIN_MIN_MS - 1 }), /WATCHDOG_BUDGET_INVALID/);
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", doneWithinMs: DONE_WITHIN_MAX_MS + 1 }), /WATCHDOG_BUDGET_INVALID/);
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "a", text: "x", doneWithinMs: 90_000.5 }), /WATCHDOG_BUDGET_INVALID/);
});

test("restore keeps the latest watchdog per source-target edge and renews it", async () => {
  const { manager, port, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const superseded = await send("a", { doneWithinMs: 60_000 });
  const latest = await send("a", { doneWithinMs: 600_000 });
  manager.dispose();

  const restoredRuntimes = new Map<string, WatchdogRuntime>();
  const restored = new AgentManager(port, { create(agent) {
    const runtime = restoredRuntimes.get(agent.agentId) ?? new WatchdogRuntime();
    restoredRuntimes.set(agent.agentId, runtime); return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restoredRuntimes.set("r", rootRuntime);
  restored.setRuntime("r", rootRuntime);
  scheduler.advance(61_000); // the superseded 1-minute watchdog must not survive restore
  assert.equal(rootRuntime.alerts.length, 0);
  scheduler.advance(539_000); // latest edge watchdog reaches its 10-minute deadline
  assert.equal(rootRuntime.alerts.length, 1);
  assert.equal(rootRuntime.alerts[0]!.messageId, latest.messageId);
  assert.equal(restored.state.getMessage(superseded.messageId)?.deadlineAlertedAt, undefined);
  assert.equal(restored.state.getMessage(latest.messageId)?.deadlineAlertCount, 1);
  scheduler.advance(600_000); // the latest watchdog renews instead of disappearing
  assert.equal(rootRuntime.alerts.length, 2);
  assert.equal(rootRuntime.alerts[1]!.messageId, latest.messageId);
  assert.equal(rootRuntime.alerts[1]!.alertCount, 2);
});

test("a new message replaces only its source-target watchdog", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const first = await send("a", { doneWithinMs: 60_000 });
  const second = await send("a", { doneWithinMs: 60_000 });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
  assert.equal(runtimes.get("r")!.alerts[0]!.messageId, second.messageId);
  assert.equal(manager.state.getMessage(first.messageId)?.deadlineAlertedAt, undefined);
  scheduler.advance(60_000);
  assert.equal(runtimes.get("r")!.alerts.length, 2);
  assert.equal(runtimes.get("r")!.alerts[1]!.messageId, second.messageId);
  assert.equal(runtimes.get("r")!.alerts[1]!.alertCount, 2);
});

test("different senders keep independent watchdogs for the same target", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a");
  await create("b", "a");
  runtimes.get("b")!.readConfirmed = false;
  const fromRoot = await manager.send({ fromAgentId: "r", toAgentId: "b", text: "root task", doneWithinMs: 60_000 });
  const fromParent = await manager.send({ fromAgentId: "a", toAgentId: "b", text: "parent task", doneWithinMs: 60_000 });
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
    messageId: "m1", alertCount: 2, deadlineAt: "d", waitedMs: 1_800_000, activity: "tool", agentState: "open", observedAt: "t",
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
