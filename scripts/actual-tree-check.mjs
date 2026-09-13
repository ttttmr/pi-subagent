import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { decodeAgentRecord, decodeMessageRecord } from "../src/core/state.ts";
import { join } from "node:path";
import { RpcClient } from "../src/rpc/client.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") throw new Error("Set PI_SUBAGENT_RUN_ACTUAL=1 for bounded Luna/high R/A/C verification");
const mode = process.argv[2] ?? "ac";
assert.ok(["ac", "restore", "close", "interrupt", "kill", "intermediate", "busy", "fork", "legacy", "idle"].includes(mode));
const model = { provider: "openai-codex", id: "gpt-5.6-luna" };
const dir = join(process.cwd(), ".local/implementation", `actual-agent-${mode}-${new Date().toISOString().replaceAll(":", "-")}`);
await mkdir(dir, { recursive: true });
const sessionFile = join(dir, "root.jsonl");
const events = [];
const evidence = { mode, dir, model, thinkingLevel: "high", processes: [], status: "running" };
let rootPaused = false;
const spawnRoot = () => {
  const client = RpcClient.spawn({ command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi", args: [
    "--mode", "rpc", "--session", sessionFile, "--model", `${model.provider}/${model.id}`, "--thinking", "high",
    "--tools", "agent_create,agent_send,agent_read,agent_list,agent_status,agent_interrupt,agent_close,agent_resume",
    "--no-extensions", "--extension", process.cwd(), "--no-skills", "--skill", join(process.cwd(), "skills/agent-coordination/SKILL.md"),
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
  ], cwd: process.cwd(), timeoutMs: 30_000 });
  client.onEvent((event) => events.push(event));
  evidence.processes.push({ role: "R", pid: client.pid, identity: getProcessIdentity(client.pid), sessionFile });
  return client;
};
let root;
const legacySources = new Map();
let legacyBoundary = 0;
async function prepareLegacyFixture() {
  const source = join(process.cwd(), ".local/implementation/actual-tree-ac-restore-2026-09-13T14-13-59.150Z/root.jsonl");
  const original = await entries(source);
  const records = new Map();
  let sequence = 0;
  for (const entry of original) if (entry.customType === "pi-subagent.state.v1") {
    sequence = Math.max(sequence, entry.data.sequence);
    if (entry.data.recordType === "agent") records.set(entry.data.data.agentId, entry.data.data);
  }
  assert.equal(records.size, 3);
  for (const agent of records.values()) {
    const file = agent.childSessionFile;
    legacySources.set(file, createHash("sha256").update(await readFile(file)).digest("hex"));
    await copyFile(file, agent.parentAgentId === null ? sessionFile : join(dir, `${agent.agentId}.jsonl`));
  }
  const native = SessionManager.open(sessionFile);
  for (const agent of records.values()) {
    const path = agent.parentAgentId === null ? sessionFile : join(dir, `${agent.agentId}.jsonl`);
    // Disposable fixture relocation via native append API; original evidence is never opened for writing.
    native.appendCustomEntry("pi-subagent.state.v1", {
      version: 1, kind: "pi-subagent-state", rootSessionId: native.getSessionId(), sequence: ++sequence, recordType: "agent",
      timestamp: new Date().toISOString(), data: { ...agent, childSessionFile: path, lastObservation: undefined },
    });
  }
  legacyBoundary = (await entries(sessionFile)).length;
  evidence.legacy = { source, hashes: Object.fromEntries(legacySources), taskEntries: original.filter((entry) => entry.data?.recordType === "task").length, legacyBoundary };
}
const save = async () => {
  await writeFile(join(dir, "events.json"), JSON.stringify(events, null, 2));
  await writeFile(join(dir, "result.json"), JSON.stringify(evidence, null, 2));
};
async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label} (${timeoutMs}ms)`);
}
async function entries(file) {
  try { const lines = (await readFile(file, "utf8")).split("\n"); lines.pop(); return lines.filter(Boolean).map((line) => JSON.parse(line)); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function state() {
  const agents = new Map(), messages = new Map();
  for (const entry of await entries(sessionFile)) {
    if (entry.customType !== "pi-subagent.state.v1") continue;
    const { recordType, data, version } = entry.data;
    if (mode !== "legacy" || version !== 1) {
      assert.equal(version, 2, "new records must use Agent-only protocol");
      assert.notEqual(recordType, "task");
    }
    if (recordType === "agent") agents.set(data.agentId, decodeAgentRecord(data, version));
    if (recordType === "message") messages.set(data.messageId, decodeMessageRecord(data, version));
  }
  assert.ok(agents.size <= 3, "maximum three model subjects R/A/C");
  for (const agent of agents.values()) if (agent.parentAgentId && agent.lastObservation?.pid && !evidence.processes.some((item) => item.pid === agent.lastObservation.pid)) {
    evidence.processes.push({ role: agent.name, agentId: agent.agentId, pid: agent.lastObservation.pid, identity: getProcessIdentity(agent.lastObservation.pid), sessionFile: agent.childSessionFile });
    await save();
  }
  return { agents: [...agents.values()], messages: [...messages.values()] };
}
const assistants = async (file) => (await entries(file)).filter((entry) => entry.type === "message" && entry.message.role === "assistant");
const hasAnswer = async (file, marker) => (await assistants(file)).some(({ message }) => message.content.some((part) => part.type === "text" && part.text.trim() === marker));
async function prompt(message) {
  const start = events.length;
  const result = await root.request({ type: "prompt", streamingBehavior: "followUp", message });
  assert.equal(result.success, true, result.error);
  await waitFor(() => events.slice(start).some((event) => event.type === "agent_settled"), 120_000, "root prompt settlement");
  return events.slice(start);
}
async function tool(name, args) {
  const result = await prompt(`Call ${name} exactly once with arguments ${JSON.stringify(args)}. Do not call any other tool or repeat previous actions. Then stop.`);
  const calls = result.filter((event) => event.type === "tool_execution_end" && event.toolName === name);
  assert.equal(calls.length, 1, `exactly one ${name}`);
  assert.equal(calls[0].isError, false, JSON.stringify(calls[0]));
  return calls[0].result;
}
async function acRound(a, c) {
  const marker = `AC_${Date.now()}`;
  const childMessage = `Read the bundled agent-coordination Skill first. Use your runtime-provided parent Agent ID, not the sender of an earlier message; call agent_list once to verify your parent if uncertain. Send exactly one agent_send to your parent Agent ID with text ASK_${marker}. Then stop, without polling. When your parent sends ANSWER_${marker}, send exactly one agent_send to your parent with text DONE_${marker} and then reply exactly C_${marker}. Do not create agents or repeat previous actions.`;
  const parentMessage = `Your existing child is ${c.agentId}. Call agent_send exactly once with agentId ${c.agentId}, text ${JSON.stringify(childMessage)}. Then stop without polling. When that child sends ASK_${marker}, send ANSWER_${marker} to it with agent_send. When it sends DONE_${marker}, reply exactly A_${marker} without sending anything else. Do not create agents or repeat earlier actions.`;
  await tool("agent_send", { agentId: a.agentId, text: parentMessage });
  const snapshot = await waitFor(async () => {
    const current = await state();
    return ["ASK", "ANSWER", "DONE"].every((prefix) => current.messages.some((message) => message.text === `${prefix}_${marker}` && message.status === "delivered")) && await hasAnswer(a.childSessionFile, `A_${marker}`) && await hasAnswer(c.childSessionFile, `C_${marker}`) ? current : undefined;
  }, 120_000, "direct A/C exchange and ordinary visible answers");
  for (const [prefix, from, to] of [["ASK", c, a], ["ANSWER", a, c], ["DONE", c, a]]) {
    const message = snapshot.messages.find((item) => item.text === `${prefix}_${marker}`);
    assert.equal(message.fromAgentId, from.agentId); assert.equal(message.toAgentId, to.agentId);
    const calls = (await assistants(from.childSessionFile)).flatMap(({ message }) => message.content).filter((part) => part.type === "toolCall");
    assert.ok(calls.some((call) => call.name === "agent_send" && call.arguments.agentId === to.agentId && call.arguments.text === message.text));
    const received = (await entries(to.childSessionFile)).find((entry) => entry.type === "custom_message" && entry.details?.messageId === message.messageId);
    assert.ok(received, "native recipient history includes authoritative message");
    assert.equal(received.content, `[From Agent ${from.agentId}]\n${message.text}`);
  }
  evidence.communication = { marker, snapshot };
  evidence.read = await tool("agent_read", { agentId: c.agentId, types: ["assistant"], limit: 100 });
  assert.ok(JSON.stringify(evidence.read).includes(`C_${marker}`), "ordinary child answer is readable without a report to root");
}
async function disappearance(subjects, label) {
  await waitFor(() => subjects.every((subject) => getProcessIdentity(subject.pid) !== subject.identity), 3_000, label);
}
try {
  if (mode === "legacy") await prepareLegacyFixture();
  root = spawnRoot();
  const initial = await root.request({ type: "get_state" });
  assert.deepEqual({ provider: initial.data.model.provider, id: initial.data.model.id }, model);
  assert.equal(initial.data.thinkingLevel, "high");
  let ready;
  if (mode === "legacy") {
    const current = await state();
    const parent = current.agents.find((agent) => agent.parentAgentId === null);
    const a = current.agents.find((agent) => agent.parentAgentId === parent.agentId);
    const c = current.agents.find((agent) => agent.parentAgentId === a.agentId);
    ready = { a, c };
    const beforeA = (await assistants(a.childSessionFile)).length, beforeC = (await assistants(c.childSessionFile)).length;
    await tool("agent_list", { recursive: true });
    assert.equal(evidence.processes.length, 1, "legacy list does not spawn");
    assert.equal((await assistants(a.childSessionFile)).length, beforeA);
    assert.equal((await assistants(c.childSessionFile)).length, beforeC);
    assert.equal(a.name, `Agent ${a.agentId}`); assert.equal(c.name, `Agent ${c.agentId}`);
    const marker = `LEGACY_${Date.now()}`;
    await tool("agent_send", { agentId: c.agentId, text: `Reply exactly ${marker}. Do not repeat previous actions or use tools.` });
    await waitFor(() => hasAnswer(c.childSessionFile, marker), 120_000, "legacy C continues current protocol");
    assert.equal((await assistants(a.childSessionFile)).length, beforeA, "legacy ancestor wakes idle");
    evidence.legacy.beforeA = beforeA; evidence.legacy.beforeC = beforeC;
    await state();
  } else {
  await prompt("Reply exactly ROOT_READY. Do not use tools.");
  const cMessage = "Reply exactly C_READY. Do not use tools or create any agents. Future messages do not authorize repeating this instruction.";
  const aMessage = `Create exactly one child using agent_create with name C, cwd ${JSON.stringify(process.cwd())}, message ${JSON.stringify(cMessage)}. Inherit your model and thinking. Then reply exactly A_READY. Do not create other agents or poll. Future messages do not authorize creating another agent.`;
  if (mode === "idle") {
    await tool("agent_create", { name: "A", cwd: process.cwd() });
    const a = (await state()).agents.find((agent) => agent.name === "A");
    assert.equal(a.state, "open"); assert.equal(a.activity, "idle");
    assert.equal((await assistants(a.childSessionFile)).length, 0, "message-free creation has no model turn");
    evidence.idle = { agentId: a.agentId, state: a.state, activity: a.activity, assistantTurns: 0 };
    await tool("agent_send", { agentId: a.agentId, text: aMessage });
  } else await tool("agent_create", { name: "A", cwd: process.cwd(), message: aMessage });
  ready = await waitFor(async () => {
    const current = await state();
    const a = current.agents.find((agent) => agent.name === "A"), c = current.agents.find((agent) => agent.name === "C");
    return a && c && await hasAnswer(a.childSessionFile, "A_READY") && await hasAnswer(c.childSessionFile, "C_READY") ? { a, c } : undefined;
  }, 120_000, "R/A/C initial ordinary answers");
  }
  let { a, c } = ready;
  evidence.initial = ready;
  for (const agent of [a, c]) {
    assert.deepEqual(agent.model, model); assert.equal(agent.thinkingLevel, "high");
    assert.ok((await entries(agent.childSessionFile)).some((entry) => entry.type === "session_info" && entry.name === agent.name), "native session name");
  }
  if (mode === "restore") {
    const old = [...evidence.processes];
    const originalExitAt = Date.now();
    await root.close(3_000, false); await disappearance(old, "original tree normal exit");
    evidence.originalExitElapsedMs = Date.now() - originalExitAt;
    assert.ok(evidence.originalExitElapsedMs <= 3_000, "original normal exit total exceeds strict bound");
    const beforeA = (await assistants(a.childSessionFile)).length, beforeC = (await assistants(c.childSessionFile)).length;
    root = spawnRoot(); await root.request({ type: "get_state" });
    await tool("agent_list", { recursive: true });
    assert.equal((await state()).agents.length, 3);
    assert.equal(evidence.processes.length, 4, "list must not spawn descendants");
    assert.equal((await assistants(a.childSessionFile)).length, beforeA);
    assert.equal((await assistants(c.childSessionFile)).length, beforeC);
    const marker = `RESTORED_${Date.now()}`;
    await tool("agent_send", { agentId: c.agentId, text: `Reply exactly ${marker}. Do not use tools or repeat prior instructions.` });
    await waitFor(() => hasAnswer(c.childSessionFile, marker), 120_000, "restored C answer");
    const current = await state();
    for (const previous of [a, c]) {
      const now = current.agents.find((agent) => agent.agentId === previous.agentId);
      assert.equal(now.childSessionFile, previous.childSessionFile); assert.notEqual(now.lastObservation.pid, previous.lastObservation.pid);
      assert.deepEqual(now.model, model); assert.equal(now.thinkingLevel, "high");
    }
    assert.equal((await assistants(a.childSessionFile)).length, beforeA, "ancestor wakes idle without model input");
    evidence.restore = { beforeA, beforeC, marker, current };
  }
  if (["ac", "restore", "legacy", "idle"].includes(mode)) await acRound(a, c);
  if (mode === "legacy") {
    const appended = (await entries(sessionFile)).slice(legacyBoundary).filter((entry) => entry.customType === "pi-subagent.state.v1");
    assert.ok(appended.length);
    assert.ok(appended.every((entry) => entry.data.version === 2 && entry.data.recordType !== "task"));
    for (const [agent, before] of [[a, evidence.legacy.beforeA], [c, evidence.legacy.beforeC]]) {
      const calls = (await assistants(agent.childSessionFile)).slice(before).flatMap(({ message }) => message.content).filter((part) => part.type === "toolCall");
      assert.ok(calls.every((call) => !["agent_assign", "agent_cancel", "task_complete", "agent_configure"].includes(call.name)), "old tools are not replayed");
    }
  }
  if (mode === "close") {
    const before = [...evidence.processes];
    await tool("agent_close", { agentId: a.agentId });
    await disappearance(before.filter((item) => item.role !== "R"), "close whole subtree");
    assert.ok((await state()).agents.filter((agent) => agent.parentAgentId).every((agent) => agent.state === "closed"));
    const counts = [(await assistants(a.childSessionFile)).length, (await assistants(c.childSessionFile)).length];
    await tool("agent_resume", { agentId: a.agentId }); await tool("agent_resume", { agentId: c.agentId });
    await state();
    assert.deepEqual([(await assistants(a.childSessionFile)).length, (await assistants(c.childSessionFile)).length], counts, "resume has no model turn");
    await acRound(a, c);
  }
  if (mode === "interrupt") {
    await tool("agent_send", { agentId: c.agentId, text: "Write a very long numbered list with 5000 different arithmetic exercises. Do not use tools or message anyone." });
    await waitFor(async () => (await state()).agents.find((agent) => agent.agentId === c.agentId)?.activity === "generating", 60_000, "C actively generating");
    evidence.interrupt = await tool("agent_interrupt", { agentId: c.agentId });
    for (const subject of evidence.processes) assert.equal(getProcessIdentity(subject.pid), subject.identity, "interrupt preserves processes");
    const marker = `CONTINUED_${Date.now()}`;
    await tool("agent_send", { agentId: c.agentId, text: `Reply exactly ${marker}. Do not use tools or continue the list.` });
    await waitFor(() => hasAnswer(c.childSessionFile, marker), 120_000, "same C continues after interrupt");
  }
  if (mode === "fork") {
    const before = await root.request({ type: "get_state" });
    const clone = await root.request({ type: "clone" }); assert.equal(clone.success, true);
    const after = await root.request({ type: "get_state" }); assert.notEqual(after.data.sessionId, before.data.sessionId);
    await disappearance(evidence.processes.filter((item) => item.role !== "R"), "fork releases old descendants");
    await tool("agent_list", { recursive: true });
    const result = await prompt(`Call agent_send once with agentId ${c.agentId}, text FORK_MUST_NOT_SEND. It should be rejected; do not retry.`);
    assert.ok(JSON.stringify(result.filter((event) => event.type === "tool_execution_end")).includes("PI_SUBAGENT_FORK_READ_ONLY"));
    evidence.fork = { before: before.data.sessionId, after: after.data.sessionId };
  }
  if (mode === "busy") {
    // Pause the root only after new input is delivered; C's real bridge tool then cannot finish.
    const marker = `BUSY_${Date.now()}`;
    await tool("agent_send", { agentId: c.agentId, text: `First think carefully about the sum of integers 1 through 1000. Then call agent_send exactly once to your parent with text ${marker}. Do not create agents.` });
    assert.equal(getProcessIdentity(root.pid), evidence.processes[0].identity);
    process.kill(root.pid, "SIGSTOP"); rootPaused = true;
    evidence.busy = await waitFor(async () => {
      const dialogue = await entries(c.childSessionFile);
      const call = dialogue.filter((entry) => entry.type === "message" && entry.message.role === "assistant").flatMap((entry) => entry.message.content).find((part) => part.type === "toolCall" && part.name === "agent_send" && part.arguments.text === marker);
      if (!call) return undefined;
      assert.equal(dialogue.some((entry) => entry.message?.role === "toolResult" && entry.message.toolCallId === call.id), false, "busy tool must lack result");
      return { marker, toolCallId: call.id };
    }, 60_000, "C native tool awaiting paused bridge");
  }
  for (const subject of evidence.processes) {
    assert.ok(subject.identity, `missing process identity ${subject.role}`);
    const turns = await assistants(subject.sessionFile); assert.ok(turns.length, `real model evidence ${subject.role}`);
    for (const { message } of turns) { assert.equal(message.provider, model.provider); assert.equal(message.model, model.id); }
  }
  evidence.injectionAt = Date.now();
  if (mode === "intermediate") {
    const parent = evidence.processes.find((item) => item.role === "A");
    assert.equal(getProcessIdentity(parent.pid), parent.identity); process.kill(parent.pid, "SIGKILL");
    await disappearance(evidence.processes.filter((item) => item.role !== "R"), "A/C automatic exit after intermediate kill");
    assert.equal(getProcessIdentity(root.pid), evidence.processes[0].identity);
    evidence.subtreeExitElapsedMs = Date.now() - evidence.injectionAt;
    assert.ok(evidence.subtreeExitElapsedMs <= 3_000, "intermediate exit total exceeds strict bound");
    await root.close(3_000, false);
  } else if (mode === "kill" || mode === "busy") { process.kill(root.pid, "SIGKILL"); rootPaused = false; }
  else await root.close(3_000, false);
  await disappearance(evidence.processes, "automatic whole-tree exit without observer descendant signals");
  evidence.exitElapsedMs = Date.now() - evidence.injectionAt;
  assert.ok(evidence.exitElapsedMs <= 3_000, "whole-tree exit total exceeds strict bound");
  evidence.status = "PASS";
} catch (error) {
  evidence.status = "FAIL"; evidence.error = String(error); process.exitCode = 1;
  if (rootPaused && !root.exited) { process.kill(root.pid, "SIGCONT"); rootPaused = false; }
  if (root && !root.exited) await root.close(5_000, false);
  evidence.remaining = evidence.processes.filter((subject) => getProcessIdentity(subject.pid) === subject.identity);
} finally {
  for (const [file, hash] of legacySources) assert.equal(createHash("sha256").update(await readFile(file)).digest("hex"), hash, "original legacy evidence unchanged");
  await save(); console.log(JSON.stringify(evidence, null, 2));
}
