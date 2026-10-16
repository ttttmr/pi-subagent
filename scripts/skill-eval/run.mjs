// Behavioral A/B run for the agent-coordination Skill: one arm × model × scenario.
// usage: node --experimental-transform-types scripts/skill-eval/run.mjs <armDir> <model> <scenario> <outDir>
// The arm directory is a complete package snapshot whose skills/ is under test; the
// root and its children run with an isolated PI_CODING_AGENT_DIR (see batch.mjs).
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { RpcClient } from "../../src/rpc/client.ts";
import { SCENARIOS, WARMUP } from "./scenarios.mjs";

const [armDir, model, scenarioName, outDir] = process.argv.slice(2).map((value, index) => index === 1 || index === 2 ? value : resolve(value));
const scenario = SCENARIOS[scenarioName];
if (!armDir || !model || !scenario || !outDir) throw new Error("usage: run.mjs <armDir> <model> <scenario> <outDir>");
const agentDir = process.env.PI_CODING_AGENT_DIR;
if (!agentDir) throw new Error("PI_CODING_AGENT_DIR must point at the isolated eval agent dir");

const ws = join(outDir, "ws");
const sessions = join(outDir, "sessions");
const rootSession = join(sessions, "root.jsonl");
await mkdir(sessions, { recursive: true });
await cp(new URL("./fixture", import.meta.url).pathname, ws, { recursive: true });
for (const args of [["init", "-q"], ["add", "."], ["-c", "user.email=eval@local", "-c", "user.name=eval", "commit", "-qm", "fixture"]]) execFileSync("git", args, { cwd: ws });

const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
for (const key of Object.keys(env)) if (key.startsWith("PI_SUBAGENT_") && key !== "PI_SUBAGENT_PI_COMMAND") delete env[key];
// Eval roots must not discover or message the user's live sessions or each other.
env.PI_SUBAGENT_PEERS = "0";
delete env.PI_TMUX_SESSION;
const timeline = [];
const mark = (type, data = {}) => { timeline.push({ at: new Date().toISOString(), type, ...data }); };
const root = RpcClient.spawn({ command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi", cwd: ws, env, timeoutMs: 60_000, args: [
  "--mode", "rpc", "--session", rootSession, "--model", model, "--thinking", "high",
  "--extension", armDir, "--skill", join(armDir, "skills/agent-coordination/SKILL.md"), "--approve",
] });
let settledCount = 0;
root.onEvent((event) => { if (event.type === "agent_settled") settledCount++; if (event.type === "rpc_stderr") mark("stderr", { text: String(event.text).slice(0, 500) }); });

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
// Whole-run budget: every wait stops here so the result is still written and the tree shut down.
const hardDeadline = Date.now() + Number(process.env.SKILL_EVAL_RUN_MS ?? 7 * 60_000);
async function entries(file) {
  try { return (await readFile(file, "utf8")).split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return {}; } }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
async function registry() {
  const agents = new Map(), messages = new Map();
  for (const entry of await entries(rootSession)) {
    if (entry.customType !== "pi-subagent.state.v1") continue;
    const { recordType, data } = entry.data ?? {};
    if (recordType === "agent") agents.set(data.agentId, data);
    if (recordType === "message") messages.set(data.messageId, data);
  }
  return { agents: [...agents.values()], messages: [...messages.values()] };
}
async function newestMtime() {
  let newest = 0;
  for (const name of await readdir(sessions)) newest = Math.max(newest, (await stat(join(sessions, name))).mtimeMs);
  return newest;
}
async function busy() {
  const state = await root.request({ type: "get_state" }).catch(() => undefined);
  if (!state?.success || state.data.isStreaming || state.data.isCompacting || state.data.pendingMessageCount > 0) return true;
  const { agents, messages } = await registry();
  const open = new Set(agents.filter((agent) => agent.state === "open" || agent.state === "starting").map((agent) => agent.agentId));
  if (agents.some((agent) => open.has(agent.agentId) && agent.parentAgentId && agent.activity !== "idle")) return true;
  return messages.some((message) => message.status === "accepted" && open.has(message.toAgentId));
}
/** Quiet: root and every open child idle, nothing queued, and no session file written for quietMs. */
async function waitQuiet(maxMs, quietMs = 10_000) {
  const deadline = Math.min(Date.now() + maxMs, hardDeadline);
  while (Date.now() < deadline) {
    if (!(await busy()) && Date.now() - await newestMtime() >= quietMs) return true;
    await sleep(2_000);
  }
  return false;
}
async function waitFor(name, maxMs) {
  const deadline = Math.min(Date.now() + maxMs, hardDeadline);
  while (Date.now() < deadline) {
    const { agents, messages } = await registry();
    const rootId = agents.find((agent) => agent.parentAgentId === null)?.agentId;
    const children = new Set(agents.filter((agent) => agent.parentAgentId === rootId).map((agent) => agent.agentId));
    if (name === "childToRoot" && messages.some((message) => children.has(message.fromAgentId) && message.toAgentId === rootId)) return true;
    if (name === "childBusy" && agents.some((agent) => children.has(agent.agentId) && agent.activity !== "idle")) return true;
    await sleep(2_000);
  }
  return false;
}
async function prompt(text) {
  mark("prompt", { text });
  const before = settledCount;
  const response = await root.request({ type: "prompt", message: text, streamingBehavior: "followUp" });
  if (!response.success) throw new Error(`prompt failed: ${response.error}`);
  const deadline = Math.min(Date.now() + 5 * 60_000, hardDeadline);
  while (settledCount === before && Date.now() < deadline) await sleep(500);
}

const result = { arm: armDir, model, scenario: scenarioName, startedAt: new Date().toISOString(), steps: [] };
try {
  await prompt(WARMUP);
  for (const step of scenario.steps) {
    const started = Date.now();
    let ok = true;
    if (step.prompt) await prompt(step.prompt);
    if (step.waitFor) ok = await waitFor(step.waitFor, step.maxMs ?? 5 * 60_000);
    if (step.quiet) ok = await waitQuiet(step.quiet, step.quietMs);
    if (step.hold) await sleep(Math.max(0, Math.min(step.hold, hardDeadline - Date.now())));
    result.steps.push({ ...step, ok, ms: Date.now() - started });
    mark("step", { step: step.label, ok });
  }
  result.status = result.steps.every((step) => step.ok) ? "completed" : "timeout";
} catch (error) {
  result.status = "error";
  result.error = String(error?.stack ?? error);
} finally {
  result.endedAt = new Date().toISOString();
  result.registry = await registry();
  try { result.finalTest = execFileSync("npm", ["test"], { cwd: ws, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).match(/ℹ (pass|fail) \d+/g); }
  catch (error) { result.finalTest = String(error.stdout ?? "").match(/ℹ (pass|fail) \d+/g); }
  result.timeline = timeline;
  await writeFile(join(outDir, "result.json"), JSON.stringify(result, null, 2));
  await root.close(30_000).catch(() => {});
}
console.log(JSON.stringify({ scenario: scenarioName, model, status: result.status, outDir }));
process.exit(0);
