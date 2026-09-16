import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient } from "../src/rpc/client.ts";
import { childSystemPromptFile } from "../src/rpc/agent-runtime.ts";
import { decodeAgentRecord } from "../src/core/state.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the bounded Luna/high profile validation");
  process.exit(0);
}

const model = { provider: "openai-codex", id: "gpt-5.6-luna" };
const thinking = "high";
const repoDir = process.cwd();
const dir = join(repoDir, ".local/implementation", `actual-profile-${new Date().toISOString().replaceAll(":", "-")}`);
await mkdir(dir, { recursive: true });
const projectDir = await mkdtemp(join(tmpdir(), "pi-subagent-profile-"));
const profilePrompt = "You are the profile reviewer. When asked to confirm your profile, reply with exactly PURPLE and nothing else.";
const profileMarkdown = `---\nname: reviewer\ndescription: Profile verification\nmodel: ${model.provider}/${model.id}\nthinking: ${thinking}\n---\n\n${profilePrompt}\n`;
await mkdir(join(projectDir, ".pi", "agents"), { recursive: true });
await writeFile(join(projectDir, ".pi", "agents", "reviewer.md"), profileMarkdown);
const sessionFile = join(dir, "root.jsonl");
const events = [];
const evidence = {
  model, thinkingLevel: thinking, projectDir, sessionFile,
  profile: { name: "reviewer", file: join(projectDir, ".pi", "agents", "reviewer.md"), prompt: profilePrompt },
  processes: [], startedAt: new Date().toISOString(), status: "running",
};
const save = async () => {
  await writeFile(join(dir, "events.json"), JSON.stringify(events, null, 2));
  await writeFile(join(dir, "result.json"), JSON.stringify(evidence, null, 2));
};

const client = RpcClient.spawn({ command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi", args: [
  "--mode", "rpc", "--session", sessionFile, "--model", `${model.provider}/${model.id}`, "--thinking", thinking,
  "--tools", "agent_create,agent_send,agent_read,agent_list,agent_status,agent_interrupt,agent_close,agent_resume,agent_profiles",
  "--no-extensions", "--extension", repoDir, "--no-skills", "--skill", join(repoDir, "skills/agent-coordination/SKILL.md"),
  "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
], cwd: projectDir, timeoutMs: 30_000 });
client.onEvent((event) => events.push(event));
evidence.processes.push({ role: "R", pid: client.pid, identity: getProcessIdentity(client.pid), sessionFile });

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
  try {
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    const parsed = [];
    for (const line of lines) { try { parsed.push(JSON.parse(line)); } catch { /* skip a partial trailing write */ } }
    return parsed;
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function agents() {
  const byId = new Map();
  for (const entry of await entries(sessionFile)) {
    if (entry.customType !== "pi-subagent.state.v1") continue;
    assert.equal(entry.data.version, 2, "profile validation uses the current protocol");
    if (entry.data.recordType === "agent") {
      const agent = decodeAgentRecord(entry.data.data, 2);
      if (agent) byId.set(agent.agentId, agent);
    }
  }
  return [...byId.values()];
}
const assistants = async (file) => (await entries(file)).filter((entry) => entry.type === "message" && entry.message.role === "assistant");
async function prompt(message) {
  const start = events.length;
  const result = await client.request({ type: "prompt", streamingBehavior: "followUp", message });
  assert.equal(result.success, true, result.error);
  await waitFor(() => events.slice(start).some((event) => event.type === "agent_settled"), 180_000, "prompt settlement");
  return events.slice(start);
}
async function tool(name, args) {
  const result = await prompt(`Call ${name} exactly once with arguments ${JSON.stringify(args)}. Do not call any other tool or repeat previous actions. Then stop.`);
  const calls = result.filter((event) => event.type === "tool_execution_end" && event.toolName === name);
  assert.equal(calls.length, 1, `exactly one ${name}`);
  assert.equal(calls[0].isError, false, JSON.stringify(calls[0]));
  return calls[0].result;
}
async function disappearance(subjects, label) {
  await waitFor(() => subjects.every((subject) => getProcessIdentity(subject.pid) !== subject.identity), 3_000, label);
}

try {
  const initial = await client.request({ type: "get_state" });
  assert.deepEqual({ provider: initial.data.model.provider, id: initial.data.model.id }, model);
  assert.equal(initial.data.thinkingLevel, thinking);
  await prompt("Reply exactly ROOT_READY. Do not use tools.");

  evidence.profiles = await tool("agent_profiles", {});
  const profileText = JSON.stringify(evidence.profiles);
  assert.ok(profileText.includes("reviewer"), "agent_profiles lists the project profile");
  assert.ok(profileText.includes(`${model.provider}/${model.id}`), "agent_profiles exposes the profile model");
  assert.ok(profileText.includes(thinking), "agent_profiles exposes the profile thinking level");
  for (const omitted of ["\"source\"", "\"scope\"", profilePrompt]) assert.equal(profileText.includes(omitted), false, `agent_profiles omits ${omitted}`);

  const childMessage = "Confirm your profile now. Do not use tools.";
  await tool("agent_create", { name: "Profile Reviewer", cwd: projectDir, profile: "reviewer", message: childMessage });
  const agent = await waitFor(async () => (await agents()).find((item) => item.name === "Profile Reviewer" && item.parentAgentId), 60_000, "profile agent record");
  assert.equal(agent.profile?.name, "reviewer");
  assert.equal(agent.profile?.prompt, profilePrompt);
  assert.deepEqual(agent.model, model);
  assert.equal(agent.thinkingLevel, thinking);
  evidence.agent = { agentId: agent.agentId, name: agent.name, profile: agent.profile, model: agent.model, thinkingLevel: agent.thinkingLevel, childSessionFile: agent.childSessionFile };
  const started = await waitFor(async () => {
    const current = (await agents()).find((item) => item.agentId === agent.agentId);
    return current?.lastObservation?.pid ? current : undefined;
  }, 60_000, "child process observation");
  evidence.processes.push({ role: "child", pid: started.lastObservation.pid, identity: getProcessIdentity(started.lastObservation.pid), sessionFile: agent.childSessionFile });

  const promptFile = childSystemPromptFile(agent.childSessionFile);
  const injected = await readFile(promptFile, "utf8");
  assert.ok(injected.includes(profilePrompt), "profile prompt is appended at child spawn");
  assert.ok(injected.includes(`Agent Profile: ${agent.profile.name}`), "profile identity is appended at child spawn");
  assert.ok(injected.includes(`Your Agent ID: ${agent.agentId}`), "own agent id is appended at child spawn");
  evidence.injected = { file: promptFile, bytes: Buffer.byteLength(injected) };

  evidence.answer = await waitFor(async () => {
    const turns = await assistants(agent.childSessionFile);
    const text = turns.at(-1)?.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
    evidence.lastAnswer = text;
    return text && /^PURPLE$/.test(text) ? text : undefined;
  }, 180_000, "profile prompt behavior appears in the child answer");
  assert.ok((await entries(agent.childSessionFile)).some((entry) => entry.type === "session_info" && entry.name === "Profile Reviewer"), "native session name");
  for (const { message } of await assistants(agent.childSessionFile)) {
    assert.equal(message.provider, model.provider);
    assert.equal(message.model, model.id);
  }

  const exitAt = Date.now();
  await client.close(3_000, false);
  await disappearance(evidence.processes, "whole-tree exit after profile run");
  evidence.exitElapsedMs = Date.now() - exitAt;
  assert.ok(evidence.exitElapsedMs <= 3_000, "profile run exit exceeds strict bound");
  evidence.status = "PASS";
} catch (error) {
  evidence.status = "FAIL"; evidence.error = String(error); process.exitCode = 1;
  if (!evidence.lastAnswer && evidence.agent?.childSessionFile) evidence.lastAnswer = (await assistants(evidence.agent.childSessionFile)).at(-1)?.message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
  if (!client.exited) await client.close(5_000, false);
  evidence.remaining = evidence.processes.filter((subject) => getProcessIdentity(subject.pid) === subject.identity);
} finally {
  await save(); console.log(JSON.stringify(evidence, null, 2));
}
