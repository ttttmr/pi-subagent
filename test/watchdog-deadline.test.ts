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

test("every message gets the default 30-minute bound unless overridden", async () => {
  const { manager, create, send } = setup();
  await create("a");
  const message = await send("a");
  assert.equal(message.doneWithinMs, DEFAULT_DONE_WITHIN_MS);
  const explicit = await send("a", { doneWithinMs: 3_600_000 });
  assert.equal(explicit.doneWithinMs, 3_600_000);
  assert.equal(manager.state.getMessage(message.messageId)?.doneWithinMs, DEFAULT_DONE_WITHIN_MS);
});

test("read plus settle inside the bound discharges the deadline silently", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(message.readAt !== undefined, true);
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt !== undefined, true);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("an unread message past its bound alerts the sender once with evidence", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(message.status, "accepted");
  scheduler.advance(61_000);
  const alerts = runtimes.get("r")!.alerts;
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.alertKind, "overdue");
  assert.equal(alerts[0]!.toAgentId, "r");
  assert.equal(alerts[0]!.childAgentId, "a");
  assert.equal(alerts[0]!.messageId, message.messageId);
  assert.equal(alerts[0]!.readAt, undefined);
  assert.match(alerts[0]!.message, /still unread/);
  assert.equal(manager.state.getMessage(message.messageId)?.deadlineAlertedAt !== undefined, true);
  // One alert per bound: advancing further does not re-alert.
  scheduler.advance(600_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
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
  assert.match(alert.message, /still unfinished/);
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

test("a settle before read does not discharge the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 60_000 });
  // This settle predates the read: the message was still queued when the turn ended.
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: new Date(scheduler.nowMs - 1).toISOString() } });
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: new Date(scheduler.nowMs + 1000).toISOString() } });
  scheduler.advance(61_000);
  assert.equal(runtimes.get("r")!.alerts.length, 1);
});

test("a settle that lands before the delivered frame still discharges the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const message = await send("a", { doneWithinMs: 60_000 });
  // The child read at t1 and settled at t2, but the settle event reaches the parent
  // before the delivered frame — timestamps, not arrival order, decide discharge.
  const t1 = new Date(scheduler.nowMs + 1_000).toISOString();
  const t2 = new Date(scheduler.nowMs + 2_000).toISOString();
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: t2 } });
  runtimes.get("a")!.emit({ type: "delivered", messageId: message.messageId, observation: { observedAt: t1 } });
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, t2);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("an in-window read settled mid-send still discharges the bound", async () => {
  const { manager, runtimes, scheduler, create, send } = setup();
  await create("a");
  const rt = runtimes.get("a")!;
  const t1 = new Date(scheduler.nowMs + 1_000).toISOString();
  const t2 = new Date(scheduler.nowMs + 2_000).toISOString();
  const original = rt.send.bind(rt);
  // The child reads at t1, its turn settles at t2, and only then does the parent's
  // send() return carrying the true read stamp — not the parent's processing time.
  rt.send = async (agent, message) => {
    const result = await original(agent, message);
    rt.emit({ type: "settled", observation: { observedAt: t2 } });
    return { ...result, observation: { observedAt: t1 } };
  };
  const message = await send("a", { doneWithinMs: 60_000 });
  assert.equal(manager.state.getMessage(message.messageId)?.readAt, t1);
  assert.equal(manager.state.getMessage(message.messageId)?.doneAt, t2);
  scheduler.advance(120_000);
  assert.deepEqual(runtimes.get("r")!.alerts, []);
});

test("an alert with no sender runtime stays unalerted and lands on later registration", async () => {
  const { manager, runtimes, scheduler, create } = setup();
  await create("a");
  runtimes.get("r")!.readConfirmed = false;
  await manager.send({ fromAgentId: "a", toAgentId: "r", text: "report", doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "exit", reason: "unknown", observation: { observedAt: "exit" } });
  scheduler.advance(61_000); // deadline passes while sender 'a' has no runtime
  assert.equal(manager.state.getMessages().find((m) => m.toAgentId === "r")?.deadlineAlertedAt, undefined);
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

test("restore re-arms live bounds, replays expired ones once, and skips finished work", async () => {
  const { manager, port, runtimes, scheduler, create, send } = setup();
  await create("a");
  runtimes.get("a")!.readConfirmed = false;
  const pending = await send("a", { doneWithinMs: 600_000 });
  const expired = await send("a", { doneWithinMs: 60_000 });
  const finished = await send("a", { doneWithinMs: 60_000 });
  runtimes.get("a")!.emit({ type: "delivered", messageId: finished.messageId, observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  runtimes.get("a")!.emit({ type: "settled", observation: { observedAt: new Date(scheduler.nowMs).toISOString() } });
  scheduler.advance(61_000); // expired's deadline passes while "down"; pending's does not.
  assert.equal(runtimes.get("r")!.alerts.length, 1); // the expired message alerted pre-restore
  const alertedAt = manager.state.getMessage(expired.messageId)?.deadlineAlertedAt;

  // Simulate a restart: new manager over the same port, manual scheduler continues.
  const restoredRuntimes = new Map<string, WatchdogRuntime>();
  const restored = new AgentManager(port, { create(agent) {
    const runtime = restoredRuntimes.get(agent.agentId) ?? new WatchdogRuntime();
    restoredRuntimes.set(agent.agentId, runtime); return runtime;
  } }, undefined, { now: () => new Date(scheduler.nowMs).toISOString() }, scheduler);
  const rootRuntime = new WatchdogRuntime();
  restoredRuntimes.set("r", rootRuntime);
  restored.setRuntime("r", rootRuntime); // first runtime registration re-arms persisted bounds
  scheduler.advance(0);
  assert.equal(rootRuntime.alerts.length, 0); // expired already alerted: no replay
  assert.equal(restored.state.getMessage(expired.messageId)?.deadlineAlertedAt, alertedAt);
  scheduler.advance(600_000); // pending's deadline arrives
  assert.equal(rootRuntime.alerts.length, 1);
  assert.equal(rootRuntime.alerts[0]!.messageId, pending.messageId);
  scheduler.advance(600_000);
  assert.equal(rootRuntime.alerts.length, 1); // still once
  assert.equal(restored.state.getMessage(finished.messageId)?.doneAt !== undefined, true);
});

test("watchdog_alert bridge envelope and receipt preserve evidence fields", () => {
  const receipt: WatchdogAlertReceipt = {
    toAgentId: "r", childAgentId: "a", childName: "a", alertKind: "overdue",
    message: "Agent did not finish within 30min: a (a) · message m1 · still unread (queued) · activity: tool, state: open · inspect with agent_status / agent_read",
    messageId: "m1", deadlineAt: "d", waitedMs: 1_800_000, activity: "tool", agentState: "open", observedAt: "t",
  };
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt }), true);
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt, alertKind: "stalled" }), false);
  assert.equal(isBridgeMessage({ type: "watchdog_alert", ...receipt, waitedMs: -1 }), false);
  const { content, details } = watchdogAlertMessage(receipt);
  assert.match(content, /did not finish within 30min/);
  assert.equal(details.alertKind, "overdue");
  assert.equal(details.messageId, "m1");
  assert.equal(WATCHDOG_ALERT_TYPE, "pi-subagent-watchdog");
});
