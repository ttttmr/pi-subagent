import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

// Real-model check: three followUp messages fired back-to-back at an idle child must
// land in its session as adjacent entries, followed by a single turn. If batching
// regressed, the first message would trigger its own turn and assistant entries would
// appear between the inbound entries.
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the real burst coalescing validation (needs a working model)");
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), "pi-subagent-burst-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const agent = {
  agentId: "burst-check",
  parentAgentId: "burst-root",
  name: "Burst coalescing check",
  rootSessionId: "burst-root",
  childSessionFile: join(dir, "child.jsonl"),
  cwd: process.cwd(),
  model: { provider: "openai-codex", id: "gpt-5.6-luna" },
  thinkingLevel: "low",
  state: "starting",
  activity: "idle",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
const runtime = new NativeProcessRuntime({
  piCommand: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
  childExtensionPath: join(process.cwd(), "src/child-extension.ts"),
  bridge,
  parentPid: process.pid,
  parentIdentity: getProcessIdentity(process.pid),
  controlTimeoutMs: 60_000,
  readConfirmTimeoutMs: 30_000,
});
const evidence = { model: agent.model, startedAt: new Date().toISOString(), steps: [] };
const step = (name, extra = {}) => { evidence.steps.push({ step: name, at: new Date().toISOString(), ...extra }); };
const message = (messageId, text) => ({ messageId, fromAgentId: agent.parentAgentId, toAgentId: agent.agentId, delivery: "followUp", text, status: "accepted", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
try {
  await runtime.start(agent);
  step("started");
  let settleTimer;
  const settled = new Promise((resolve, reject) => {
    settleTimer = setTimeout(() => reject(new Error("burst turn did not settle in 90 seconds")), 90_000);
    runtime.onLifecycleEvent((event) => { if (event.type === "settled") { clearTimeout(settleTimer); resolve(event); } });
  });
  settled.catch(() => undefined);
  // Fire all three sends without awaiting between them, so they land inside one window.
  const sends = [
    runtime.send(agent, message("burst-1", "Burst marker 1. Reply with exactly: OK")),
    runtime.send(agent, message("burst-2", "Burst marker 2. Reply with exactly: OK")),
    runtime.send(agent, message("burst-3", "Burst marker 3. Reply with exactly: OK")),
  ];
  step("burst-sent");
  const results = await Promise.all(sends);
  for (const result of results) {
    if (!result.delivered) throw new Error(result.error ?? "burst send was not delivered");
  }
  step("all-delivered");
  await settled;
  step("settled");
  const lines = (await readFile(agent.childSessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const inboundIndexes = [];
  lines.forEach((entry, index) => {
    if (entry.type === "custom_message" && entry.customType === "pi-subagent-message" && /Burst marker/.test(String(entry.content))) inboundIndexes.push(index);
  });
  if (inboundIndexes.length !== 3) throw new Error(`expected 3 inbound entries, found ${inboundIndexes.length}`);
  // No assistant reply may sit between the first and the last inbound entry: that would
  // mean the first message already triggered its own turn before the rest arrived.
  let interleaved = 0;
  for (let index = inboundIndexes[0]; index <= inboundIndexes[inboundIndexes.length - 1]; index++) {
    const entry = lines[index];
    if (entry.type === "message" && entry.message?.role === "assistant") interleaved += 1;
  }
  evidence.inboundIndexes = inboundIndexes;
  evidence.interleavedAssistant = interleaved;
  if (interleaved !== 0) throw new Error(`inbound messages were split across turns (${interleaved} assistant entries between them)`);
  evidence.verdict = "the burst landed as adjacent entries inside a single turn";
} finally {
  await runtime.close(agent).catch(() => undefined);
  await bridge.close().catch(() => undefined);
}
evidence.finishedAt = new Date().toISOString();
console.log(JSON.stringify(evidence, null, 2));
