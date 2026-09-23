import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient } from "../src/rpc/client.ts";
import { decodeAgentRecord } from "../src/core/state.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 for real Luna/high fork validation");
  process.exit(0);
}
const model = { provider: "openai-codex", id: "gpt-5.6-luna" };
const repoDir = process.cwd();
const dir = join(repoDir, ".local/implementation", `actual-fork-${new Date().toISOString().replaceAll(":", "-")}`);
await mkdir(dir, { recursive: true });
const projectDir = await mkdtemp(join(tmpdir(), "pi-subagent-fork-"));
const evidence = { model, thinkingLevel: "high", dir, projectDir, status: "running", processes: [] };
const roots = [];
const hash = (text) => createHash("sha256").update(text).digest("hex");
async function waitFor(check, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${label}`);
}
async function entries(file) {
  try { return (await readFile(file, "utf8")).split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function agents(root) {
  const records = new Map();
  for (const entry of await entries(root.file)) {
    if (entry.customType !== "pi-subagent.state.v1" || entry.data.recordType !== "agent") continue;
    const agent = decodeAgentRecord(entry.data.data, entry.data.version);
    if (agent) records.set(agent.agentId, agent);
  }
  return [...records.values()];
}
async function prompt(root, message) {
  const start = root.events.length;
  const response = await root.client.request({ type: "prompt", streamingBehavior: "followUp", message });
  assert.equal(response.success, true, response.error);
  await waitFor(() => root.events.slice(start).some((event) => event.type === "agent_settled"), "root settlement");
  return root.events.slice(start);
}
async function tool(root, name, args) {
  const events = await prompt(root, `Call ${name} exactly once with arguments ${JSON.stringify(args)}. Do not call any other tools. Then stop. On any child notification simply acknowledge without tools.`);
  const calls = events.filter((event) => event.type === "tool_execution_end" && event.toolName === name);
  assert.equal(calls.length, 1, `exactly one ${name}`);
  assert.equal(calls[0].isError, false, JSON.stringify(calls[0]));
}
async function startRoot(name) {
  const root = { name, file: join(dir, `${name}.jsonl`), events: [] };
  root.client = RpcClient.spawn({ command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi", args: [
    "--mode", "rpc", "--session", root.file, "--model", `${model.provider}/${model.id}`, "--thinking", "high",
    "--tools", "agent_create,agent_send,agent_close,agent_status", "--no-extensions", "--extension", repoDir,
    "--no-skills", "--skill", join(repoDir, "skills/agent-coordination/SKILL.md"),
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
  ], cwd: projectDir, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_SUBAGENT_") || key === "PI_SUBAGENT_PI_COMMAND")), timeoutMs: 30_000 });
  roots.push(root);
  root.client.onEvent((event) => root.events.push(event));
  evidence.processes.push({ role: name, pid: root.client.pid, identity: getProcessIdentity(root.client.pid) });
  const state = await root.client.request({ type: "get_state" });
  assert.deepEqual({ provider: state.data.model.provider, id: state.data.model.id }, model);
  assert.equal(state.data.thinkingLevel, "high");
  await prompt(root, "Reply exactly ROOT_READY without tools. Later child reports require only a brief acknowledgement, no tools.");
  root.id = (await entries(root.file))[0].id;
  return root;
}
async function child(root, name) {
  const agent = await waitFor(async () => (await agents(root)).find((record) => record.name === name && record.lastObservation?.pid), "child process");
  evidence.processes.push({ role: name, pid: agent.lastObservation.pid, identity: getProcessIdentity(agent.lastObservation.pid) });
  assert.deepEqual(agent.model, model);
  assert.equal(agent.thinkingLevel, "high");
  return agent;
}
const assistantEntries = async (file) => (await entries(file)).filter((entry) => entry.type === "message" && entry.message.role === "assistant");
async function report(agent, prefix, skip = 0) {
  return waitFor(async () => {
    for (const entry of (await assistantEntries(agent.childSessionFile)).slice(skip)) {
      const call = entry.message.content.find((part) => part.type === "toolCall" && part.name === "agent_send" && part.arguments.text?.startsWith(prefix));
      if (call) {
        const result = (await entries(agent.childSessionFile)).find((item) => item.message?.role === "toolResult" && item.message.toolCallId === call.id);
        if (result && !result.message.isError) return call.arguments;
      }
    }
  }, `${prefix} delivered`);
}
async function stopRoot(root) {
  await root.client.close(5_000, false);
  await waitFor(() => evidence.processes.every((p) => getProcessIdentity(p.pid) !== p.identity), "tree exit", 5_000);
}
try {
  const nonce = `finding-${randomUUID()}`;
  const first = await startRoot("source-root");
  await tool(first, "agent_create", { name: "Source", model: `${model.provider}/${model.id}`, thinking: "high", message: `Remember the historical finding: ${nonce}. Use agent_send to tell your current parent exactly SOURCE_READY, without including the finding. Then finish with SOURCE_DONE. Do not use filesystem or other tools.` });
  const source = await child(first, "Source");
  const sourceReport = await report(source, "SOURCE_READY");
  assert.equal(sourceReport.agentId, first.id);
  assert.equal(sourceReport.text, "SOURCE_READY");
  await waitFor(async () => (await assistantEntries(source.childSessionFile)).some((entry) => entry.message.content.some((part) => part.type === "text" && part.text.includes("SOURCE_DONE"))), "source final answer");
  await stopRoot(first);
  const original = await readFile(source.childSessionFile, "utf8");
  const sourceAssistants = await assistantEntries(source.childSessionFile);
  assert.ok(sourceAssistants.every((entry) => !JSON.stringify(entry.message.content.filter((part) => part.type === "text" || part.type === "toolCall")).includes(nonce)), "source output does not disclose finding");
  const sourceTurns = sourceAssistants.length;
  evidence.source = { ...source, sha256: hash(original) };

  const second = await startRoot("fork-root");
  assert.notEqual(second.id, first.id);
  await tool(second, "agent_create", { name: "Fork", forkId: source.agentId, model: `${model.provider}/${model.id}`, thinking: "high", message: "Retrieve the historical finding from your inherited conversation, without filesystem access or redoing work. Send your CURRENT parent exactly one agent_send report whose text is FORK_REPORT followed by JSON with finding, self (current Your Agent ID), parent (current Parent Agent ID). Use no other tools. Then finish with FORK_DONE." });
  const fork = await child(second, "Fork");
  evidence.fork = fork;
  assert.notEqual(fork.agentId, source.agentId);
  assert.notEqual(fork.lastObservation.connectionId, source.lastObservation.connectionId);
  const sourceProcess = evidence.processes.find((p) => p.role === "Source");
  const forkProcess = evidence.processes.find((p) => p.role === "Fork");
  assert.notDeepEqual([forkProcess.pid, forkProcess.identity], [sourceProcess.pid, sourceProcess.identity], "fresh process generation");
  assert.equal(fork.parentAgentId, second.id);
  assert.equal(fork.fork.agentId, source.agentId);
  const received = await report(fork, "FORK_REPORT", sourceTurns);
  evidence.report = received;
  assert.equal(received.agentId, second.id);
  const payload = JSON.parse(received.text.slice("FORK_REPORT".length).trim());
  assert.deepEqual(payload, { finding: nonce, self: fork.agentId, parent: second.id });
  await waitFor(async () => (await assistantEntries(fork.childSessionFile)).slice(sourceTurns).some((entry) => entry.message.content.some((part) => part.type === "text" && part.text.includes("FORK_DONE"))), "fork final answer");
  const forkReports = (await assistantEntries(fork.childSessionFile)).slice(sourceTurns).flatMap((entry) => entry.message.content).filter((part) => part.type === "toolCall" && part.name === "agent_send");
  assert.equal(forkReports.length, 1, "exactly one fork report");
  const forkText = await readFile(fork.childSessionFile, "utf8");
  assert.ok(forkText.slice(forkText.indexOf("\n") + 1).startsWith(original.slice(original.indexOf("\n") + 1)), "inherited bytes unchanged");
  const forkEntries = await entries(fork.childSessionFile);
  const marker = forkEntries.find((entry) => entry.customType === "pi-subagent-fork");
  assert.ok(marker);
  assert.ok(!JSON.stringify(marker.content).includes("Root Session ID"));
  assert.equal(forkEntries[0].id, fork.agentId);
  assert.equal(forkEntries[0].parentSession, second.file);
  assert.equal((await agents(second)).some((record) => record.agentId === source.agentId), false, "old agent not registered in new tree");
  for (const file of [first.file, second.file, source.childSessionFile, fork.childSessionFile]) {
    const turns = await assistantEntries(file);
    assert.ok(turns.length);
    for (const { message } of turns) { assert.equal(message.provider, model.provider); assert.equal(message.model, model.id); }
    assert.ok((await entries(file)).some((entry) => entry.type === "thinking_level_change" && entry.thinkingLevel === "high"), `high thinking: ${file}`);
  }
  await stopRoot(second);
  assert.equal(await readFile(source.childSessionFile, "utf8"), original, "source stays untouched");
  evidence.status = "PASS";
} catch (error) {
  evidence.status = "FAIL"; evidence.error = error.stack; process.exitCode = 1;
} finally {
  for (const root of roots) if (!root.client.exited) await root.client.close(5_000, false);
  evidence.remainingProcesses = evidence.processes.filter((p) => getProcessIdentity(p.pid) === p.identity);
  await writeFile(join(dir, "events.json"), JSON.stringify(roots.map(({ name, events }) => ({ name, events })), null, 2));
  await writeFile(join(dir, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
