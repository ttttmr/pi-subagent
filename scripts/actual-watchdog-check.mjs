import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") throw new Error("Set PI_SUBAGENT_RUN_ACTUAL=1 for bounded Luna/high watchdog validation");

const model = { provider: "openai-codex", id: "gpt-5.6-luna" };
const thinkingLevel = "high";
const boundMs = 60_000;
const dir = await mkdtemp(join(tmpdir(), "pi-subagent-watchdog-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const childSessionFile = join(dir, "child.jsonl");
const evidence = { model, thinkingLevel, boundMs, dir, status: "running", processes: [] };
const alerts = [];
const outgoing = [];
let childRuntime;

const senderRuntime = {
  async start() { return { observedAt: new Date().toISOString() }; },
  async send(_agent, message) {
    outgoing.push(message);
    return { delivered: true, observation: { observedAt: new Date().toISOString() } };
  },
  deliverWatchdogAlert(receipt) { alerts.push(receipt); },
  onLifecycleEvent() { return () => {}; },
};

const manager = new AgentManager(new FakeNativeStatePort({ rootSessionId: "actual-watchdog-root" }), {
  create(agent) {
    assert.equal(agent.agentId, "a");
    childRuntime = new NativeProcessRuntime({
      piCommand: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
      childExtensionPath: join(process.cwd(), "src/child-extension.ts"),
      bridge,
      parentPid: process.pid,
      parentIdentity: getProcessIdentity(process.pid),
      controlTimeoutMs: 60_000,
    });
    return childRuntime;
  },
}, undefined, undefined);

async function save() {
  await mkdir(join(process.cwd(), ".local/implementation"), { recursive: true });
  await writeFile(join(process.cwd(), `.local/implementation/actual-watchdog-result-${new Date().toISOString().replaceAll(":", "-")}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label} (${timeoutMs}ms)`);
}

async function childEntries() {
  try {
    const lines = (await readFile(childSessionFile, "utf8")).split("\n");
    lines.pop();
    return lines.filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

try {
  const root = manager.registerRoot({
    name: "Actual Watchdog Root", agentId: "r", childSessionFile: join(dir, "root.jsonl"), cwd: process.cwd(),
    model, thinkingLevel,
  });
  manager.setRuntime(root.agentId, senderRuntime);
  const created = await manager.create({
    name: "Actual Watchdog Child", agentId: "a", parentAgentId: "r", childSessionFile, cwd: process.cwd(), model, thinkingLevel,
  });
  evidence.child = { agentId: created.agent.agentId, pid: created.observation.pid, model: created.agent.model, thinkingLevel: created.agent.thinkingLevel };
  evidence.processes.push({ role: "A", pid: created.observation.pid, identity: getProcessIdentity(created.observation.pid), sessionFile: childSessionFile });
  assert.deepEqual(created.agent.model, model);
  assert.equal(created.agent.thinkingLevel, thinkingLevel);

  const instruction = [
    "Read the bundled agent-coordination Skill first.",
    "For this validation, do not call any tools and do not send any agent message.",
    "Reply with exactly WATCHDOG_CHILD_READ and then stop.",
  ].join(" ");
  const sent = await manager.send({ fromAgentId: "r", toAgentId: "a", text: instruction, expectsReply: true, replyWithinMs: boundMs });
  assert.equal(sent.toAgentId, "a");
  const initial = manager.state.getMessage(sent.messageId);
  assert.ok(initial?.readAt, "real child must read the bounded message");
  const initialDeadlineAt = initial.replyDueAt;
  assert.ok(initialDeadlineAt);
  evidence.message = { messageId: sent.messageId, createdAt: initial.createdAt, readAt: initial.readAt, replyDueAt: initialDeadlineAt };

  const first = await waitFor(() => {
    if (manager.state.getMessage(sent.messageId)?.doneAt) throw new Error("real child sent a reply instead of remaining silent");
    return alerts.find((alert) => alert.messageId === sent.messageId && alert.alertCount === 1);
  }, boundMs + 30_000, "first real watchdog alert");
  const afterFirst = manager.state.getMessage(sent.messageId);
  assert.equal(afterFirst?.doneAt, undefined, "watchdog alert must not mark the delegation complete");
  assert.equal(afterFirst?.replyAlertCount, 1);
  assert.ok(Date.parse(afterFirst?.replyDueAt ?? "") > Date.parse(afterFirst?.replyAlertedAt ?? ""), "alert must persist the next deadline");
  assert.equal(first.alertKind, "overdue");
  assert.equal(first.messageId, sent.messageId);
  assert.equal(first.replyDueAt, initialDeadlineAt, "alert evidence must name the expired deadline");
  evidence.firstAlert = first;

  const second = await waitFor(() => {
    if (manager.state.getMessage(sent.messageId)?.doneAt) throw new Error("real child sent a reply after the first alert");
    return alerts.find((alert) => alert.messageId === sent.messageId && alert.alertCount === 2);
  }, boundMs + 30_000, "renewed real watchdog alert");
  const afterSecond = manager.state.getMessage(sent.messageId);
  assert.equal(afterSecond?.replyAlertCount, 2);
  assert.equal(second.messageId, sent.messageId);
  assert.equal(outgoing.length, 0, "silent real child must not send a report or nudge");
  evidence.secondAlert = second;
  evidence.childEntries = (await childEntries()).filter((entry) => entry.type === "message" && entry.message.role === "assistant").length;

  const report = await manager.send({ fromAgentId: "a", toAgentId: "r", text: "DONE: no reply expected", expectsReply: false });
  assert.equal(report.replyWithinMs, undefined, "child→parent reports without expectsReply must not carry a reply bound");
  assert.equal(manager.state.getMessage(report.messageId)?.replyWithinMs, undefined);
  assert.equal(alerts.length, 2, "the upward report must not create another watchdog alert");
  evidence.upwardReport = { messageId: report.messageId, status: report.status };

  await manager.close("a");
  manager.dispose();
  await bridge.close();
  await waitFor(() => getProcessIdentity(created.observation.pid) !== evidence.processes[0].identity, 3_000, "real child exit");
  evidence.status = "PASS";
} catch (error) {
  evidence.status = "FAIL";
  evidence.error = String(error);
  process.exitCode = 1;
  await childRuntime?.close(manager.state.getAgent("a") ?? { agentId: "a", name: "Actual Watchdog Child", state: "open" }).catch(() => undefined);
  manager.dispose();
  await bridge.close().catch(() => undefined);
} finally {
  await save();
  console.log(JSON.stringify(evidence, null, 2));
}
