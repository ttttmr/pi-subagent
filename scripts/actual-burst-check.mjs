import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeServer } from "../src/bridge/server.ts";
import { agentBatchMembers, agentDeliveryMessageIds } from "../src/core/message-batch.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

// Actual model oracle: one idle burst must produce one consumed native envelope,
// and the model must echo every unpredictable marker, not only the last message.
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the real burst coalescing validation (needs a working model)");
  process.exit(0);
}

// Retain the isolated transcript for inspection; its path is included in the evidence.
const dir = await mkdtemp(join(tmpdir(), "pi-subagent-burst-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const now = new Date().toISOString();
const agent = {
  agentId: "burst-check", parentAgentId: "burst-root", name: "Burst coalescing check", rootSessionId: "burst-root",
  childSessionFile: join(dir, "child.jsonl"), cwd: process.cwd(),
  model: { provider: "openai-codex", id: "gpt-5.6-luna" }, thinkingLevel: "high",
  state: "starting", activity: "idle", createdAt: now, updatedAt: now,
};
const runtime = new NativeProcessRuntime({
  piCommand: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
  childExtensionPath: join(process.cwd(), "src/child-extension.ts"), bridge,
  parentPid: process.pid, parentIdentity: getProcessIdentity(process.pid),
  controlTimeoutMs: 60_000, readConfirmTimeoutMs: 30_000,
});
const markers = Array.from({ length: 3 }, () => randomUUID());
const messages = markers.map((marker, index) => ({
  messageId: `burst-${index + 1}`, fromAgentId: agent.parentAgentId, toAgentId: agent.agentId,
  delivery: "followUp", expectsReply: false, status: "accepted", createdAt: now, updatedAt: now,
  text: `Validation marker: ${marker}. In your final answer echo ALL Validation marker values from this batch exactly once. Do not use tools or send messages.`,
}));
const evidence = { model: agent.model, thinkingLevel: agent.thinkingLevel, sessionFile: agent.childSessionFile, markers, startedAt: now };
let settleTimer;
let unsubscribe;
let pid;
try {
  const observation = await runtime.start(agent);
  pid = observation.pid;
  const settled = new Promise((resolve, reject) => {
    settleTimer = setTimeout(() => reject(new Error("burst turn did not settle in 90 seconds")), 90_000);
    unsubscribe = runtime.onLifecycleEvent((event) => {
      if (event.type === "settled") { clearTimeout(settleTimer); resolve(); }
    });
  });
  settled.catch(() => undefined);
  evidence.results = await Promise.all(messages.map((message) => runtime.send(agent, message)));
  for (const result of evidence.results) {
    assert.equal(result.delivered, true, result.error);
    assert.notEqual(result.readConfirmed, false, "acceptance without native read confirmation is not a pass");
  }
  await settled;
  const entries = (await readFile(agent.childSessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const inbound = entries.filter((entry) => entry.type === "custom_message" && agentDeliveryMessageIds(entry).length);
  assert.equal(inbound.length, 1, "burst must be a single native envelope");
  assert.equal(agentBatchMembers(inbound[0]).length, messages.length);
  assert.deepEqual(agentDeliveryMessageIds(inbound[0]), messages.map((message) => message.messageId));
  const replies = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
  assert.equal(replies.length, 1, "idle burst must produce one assistant reply");
  assert.ok(entries.indexOf(replies[0]) > entries.indexOf(inbound[0]));
  const content = replies[0].message.content;
  assert.equal(content.filter((part) => part.type === "toolCall").length, 0);
  evidence.reply = content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
  for (const marker of markers) assert.equal(evidence.reply.split(marker).length - 1, 1, `missing or duplicated marker: ${marker}`);
  evidence.verdict = "PASS: one batch, three native read confirmations, one assistant reply, every marker echoed";
} finally {
  clearTimeout(settleTimer);
  unsubscribe?.();
  try { evidence.close = await runtime.close(agent); }
  finally { await bridge.close(); }
  console.log(JSON.stringify({ ...evidence, finishedAt: new Date().toISOString() }, null, 2));
  assert.equal(evidence.close.exited, true, "child exit must be confirmed");
  if (pid) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "child PID must no longer exist");
}
