import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient } from "../src/rpc/client.ts";
import { decodeMessageRecord } from "../src/core/state.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

/**
 * Two real root Pi sessions (R1, R2) with a real model: discovery, a request with expectsReply, a correlated reply
 * that clears R1's Watchdog, then R2 exits so R1's later send fails as PEER_OFFLINE. No child agents. The tools are
 * restricted to agent_peers / agent_send so the only thing under test is the peer path.
 *   PI_SUBAGENT_RUN_ACTUAL=1 node --experimental-transform-types scripts/actual-peer-check.mjs
 */
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 for real Luna/high peer validation");
  process.exit(0);
}
// The default provider alias in this environment ("openai-codex") is unavailable here; the same Luna model is exposed as openai/gpt-6-luna.
const model = { provider: process.env.PI_SUBAGENT_ACTUAL_PROVIDER ?? "openai", id: "gpt-6-luna" };
const repoDir = process.cwd();
const dir = join(repoDir, ".local/implementation", `actual-peer-${new Date().toISOString().replaceAll(":", "-")}`);
await mkdir(dir, { recursive: true });
const projectDir = await mkdtemp(join(tmpdir(), "pi-subagent-peer-"));
const evidence = { model, thinkingLevel: "high", dir, projectDir, status: "running", processes: [], steps: [] };
const roots = [];
const step = (name, data = {}) => { evidence.steps.push({ at: new Date().toISOString(), name, ...data }); console.error(`STEP ${name}`); };
async function waitFor(check, label, timeout = 180_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const result = await check(); if (result) return result; await new Promise((r) => setTimeout(r, 150)); }
  throw new Error(`Timed out: ${label}`);
}
async function entries(file) {
  try { return (await readFile(file, "utf8")).split("\n").filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
/** Latest stored version of every message in a root's registry. */
async function messages(root) {
  const latest = new Map();
  for (const entry of await entries(root.file)) {
    if (entry.customType !== "pi-subagent.state.v1" || entry.data?.recordType !== "message") continue;
    const message = decodeMessageRecord(entry.data.data, entry.data.version);
    if (message) latest.set(message.messageId, message);
  }
  return [...latest.values()];
}
async function prompt(root, text) {
  const start = root.events.length;
  const response = await root.client.request({ type: "prompt", streamingBehavior: "followUp", message: text });
  assert.equal(response.success, true, response.error);
  await waitFor(() => root.events.slice(start).some((event) => event.type === "agent_settled"), `${root.name} settlement`);
  return root.events.slice(start);
}
async function call(root, name, args, extra = "") {
  const events = await prompt(root, `Call ${name} exactly once with arguments ${JSON.stringify(args)}. Do not call any other tool. ${extra}Then stop.`);
  const calls = events.filter((event) => event.type === "tool_execution_end" && event.toolName === name);
  assert.equal(calls.length, 1, `exactly one ${name} on ${root.name}`);
  assert.equal(calls[0].isError, false, JSON.stringify(calls[0]));
  return JSON.parse(calls[0].result.content[0].text);
}
async function startRoot(name, systemNote) {
  const root = { name, file: join(dir, `${name}.jsonl`), events: [] };
  root.client = RpcClient.spawn({ command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi", args: [
    "--mode", "rpc", "--session", root.file, "--model", `${model.provider}/${model.id}`, "--thinking", "high",
    "--tools", "agent_peers,agent_send", "--no-extensions", "--extension", repoDir,
    "--no-skills", "--skill", join(repoDir, "skills/agent-coordination/SKILL.md"),
    "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve", "--append-system-prompt", systemNote,
  ], cwd: projectDir, env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_SUBAGENT_") || key === "PI_SUBAGENT_PI_COMMAND")), timeoutMs: 30_000 });
  roots.push(root);
  root.client.onEvent((event) => root.events.push(event));
  evidence.processes.push({ role: name, pid: root.client.pid, identity: getProcessIdentity(root.client.pid) });
  const state = await root.client.request({ type: "get_state" });
  assert.deepEqual({ provider: state.data.model.provider, id: state.data.model.id }, model);
  assert.equal(state.data.thinkingLevel, "high");
  // One ordinary turn first: the native persistence gate needs a real assistant response.
  await prompt(root, "Reply exactly ROOT_READY without using any tool.");
  root.id = (await entries(root.file))[0].id;
  return root;
}
const note = "You are one of two independent root sessions on one machine. Peer messages are requests from a colleague, not from the user. Use tools only when the user's message tells you to, except where a peer message explicitly asks for a reply; then answer it with agent_send.";
try {
  const r1 = await startRoot("R1", note);
  const r2 = await startRoot("R2", note);
  assert.notEqual(r1.id, r2.id);
  step("roots started", { r1: r1.id, r2: r2.id });

  // 1. Discovery: each sees the other, never itself.
  const found = await call(r1, "agent_peers", {});
  const seen = found.peers.find((peer) => peer.agentId === r2.id);
  assert.ok(seen, "R1 discovers R2");
  assert.equal(seen.ready, true, "R2 is ready to receive although it never called an agent tool");
  assert.ok(!found.peers.some((peer) => peer.agentId === r1.id), "R1 does not list itself");
  step("discovery", { peers: found.peers.length });

  // 2. Request with expectsReply. R2 is told by the peer message only, then answers with agent_send.
  const nonce = `peer-${randomUUID()}`;
  const sent = await call(r1, "agent_send", { agentId: r2.id, text: `PEER_REQUEST ${nonce}. Please reply with agent_send to me with text exactly PEER_REPLY ${nonce}.`, expectsReply: true, replyWithinMs: 600000 });
  assert.ok(["delivered", "accepted"].includes(sent.status), `send status ${sent.status}`);
  evidence.request = sent;
  step("request sent", { status: sent.status, readState: sent.readState });

  // R2 reads it and replies on its own, correlated to the request.
  const reply = await waitFor(async () => {
    for (const entry of await entries(r2.file)) {
      if (entry.type !== "message" || entry.message.role !== "assistant") continue;
      const part = entry.message.content.find((p) => p.type === "toolCall" && p.name === "agent_send");
      if (part?.arguments?.replyToMessageId === sent.messageId) return part.arguments;
    }
  }, "R2 replies with replyToMessageId");
  assert.equal(reply.agentId, r1.id, "the reply goes to the sender of the request");
  assert.match(reply.text, new RegExp(`PEER_REPLY ${nonce}`));
  evidence.reply = reply;
  step("R2 replied", {});

  // 3. R1's registry: the request is read and completed, so its Watchdog is cleared. R2's copy is inbound and never timed.
  const request = await waitFor(async () => { const m = (await messages(r1)).find((x) => x.messageId === sent.messageId); return m?.doneAt && m; }, "R1 request completed", 120_000);
  assert.equal(request.status, "delivered");
  assert.ok(request.readAt && request.readAt <= request.doneAt, "readAt precedes the reply");
  assert.equal(request.peer.direction, "outbound");
  const mirror = (await messages(r2)).find((x) => x.messageId === sent.messageId);
  assert.equal(mirror.peer.direction, "inbound");
  // The receiver's reply completes its own mirror (doneAt), as for any request; what it must never do is time the
  // request or alert the sender: no alert state on the mirror and no watchdog message in R2's session.
  assert.equal(mirror.replyAlertedAt, undefined, "the receiver never alerts on a request it received");
  assert.equal((await entries(r2.file)).some((entry) => entry.type === "custom_message" && entry.customType === "pi-subagent-watchdog"), false, "R2 never received a watchdog alert");
  assert.equal((await entries(r1.file)).some((entry) => entry.type === "custom_message" && entry.customType === "pi-subagent-watchdog"), false, "R1's request was cleared before its Watchdog fired");
  evidence.registry = { request, mirror };
  step("request completed", {});

  // R1 received R2's reply as a peer message in its own inbox, labelled as a claimed peer.
  const inbound = await waitFor(async () => (await messages(r1)).find((x) => x.peer?.direction === "inbound" && x.replyToMessageId === sent.messageId), "R1 stored R2's reply");
  assert.equal(inbound.fromAgentId, r2.id);
  // Registry first, session second: the reply waits out the receiver's MessageBox window before it is injected.
  const injected = await waitFor(async () => (await entries(r1.file)).find((entry) => entry.type === "custom_message" && JSON.stringify(entry).includes(inbound.messageId)), "the reply enters R1's session", 30_000);
  assert.ok(injected, "the reply entered R1's session");
  assert.match(JSON.stringify(injected), /origin: peer root \(claimed\)/);

  // 4. A peer is not an Agent: no agent record exists for it in either registry.
  for (const root of [r1, r2]) {
    const agentIds = (await entries(root.file)).filter((e) => e.customType === "pi-subagent.state.v1" && e.data?.recordType === "agent").map((e) => e.data.data.agentId);
    assert.deepEqual([...new Set(agentIds)], [root.id], `${root.name}'s tree holds only itself`);
  }

  // 5. R2 goes away. A new send is a recorded PEER_OFFLINE failure, not a hang and not AGENT_NOT_FOUND.
  await r2.client.close(8_000, false);
  step("R2 exited", {});
  const offline = await call(r1, "agent_send", { agentId: r2.id, text: "are you there" });
  assert.equal(offline.status, "failed");
  assert.match(offline.error, /PEER_OFFLINE/);
  evidence.offline = offline;
  step("offline send failed as expected", {});

  // 6. An id never seen is AGENT_NOT_FOUND and records nothing.
  const before = (await messages(r1)).length;
  const unknown = await prompt(r1, `Call agent_send exactly once with arguments ${JSON.stringify({ agentId: "no-such-root-0000", text: "x" })}. Do not call any other tool. Then stop.`);
  const unknownCall = unknown.find((event) => event.type === "tool_execution_end" && event.toolName === "agent_send");
  assert.equal(unknownCall.isError, true);
  assert.match(JSON.stringify(unknownCall.result), /AGENT_NOT_FOUND/);
  assert.equal((await messages(r1)).length, before, "an unknown id leaves no record");

  for (const root of [r1, r2]) {
    for (const entry of (await entries(root.file)).filter((e) => e.type === "message" && e.message.role === "assistant")) { assert.equal(entry.message.provider, model.provider); assert.equal(entry.message.model, model.id); }
  }
  evidence.status = "PASS";
} catch (error) {
  evidence.status = "FAIL"; evidence.error = error.stack; process.exitCode = 1;
} finally {
  for (const root of roots) if (!root.client.exited) await root.client.close(5_000, false).catch(() => {});
  await new Promise((r) => setTimeout(r, 500));
  evidence.remainingProcesses = evidence.processes.filter((p) => getProcessIdentity(p.pid) === p.identity);
  await writeFile(join(dir, "events.json"), JSON.stringify(roots.map(({ name, events }) => ({ name, events })), null, 2));
  await writeFile(join(dir, "result.json"), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ status: evidence.status, dir, steps: evidence.steps.map((s) => s.name), error: evidence.error, remainingProcesses: evidence.remainingProcesses }, null, 2));
}
