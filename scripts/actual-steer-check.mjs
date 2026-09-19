import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

// Real-model check: on a busy child, queued followUps plus a steer flush immediately
// as one batch — the steer lands mid-turn (before the busy turn's final reply) while
// the followUps keep their own semantics and land in history at turn end.
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the real steer-burst validation (needs a working model)");
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), "pi-subagent-steer-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const agent = {
  agentId: "steer-check",
  parentAgentId: "steer-root",
  name: "Steer mixed-batch check",
  rootSessionId: "steer-root",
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
  readConfirmTimeoutMs: 60_000,
});
const evidence = { model: agent.model, startedAt: new Date().toISOString(), steps: [] };
const step = (name, extra = {}) => { evidence.steps.push({ step: name, at: new Date().toISOString(), ...extra }); };
const message = (messageId, text, delivery = "followUp") => ({ messageId, fromAgentId: agent.parentAgentId, toAgentId: agent.agentId, delivery, text, status: "accepted", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  await runtime.start(agent);
  step("started");
  // Make the child busy for ~20s so the batch lands mid-turn.
  const busy = await runtime.send(agent, message("busy-1", "Run this exact bash command and wait for it to finish: sleep 20. Then reply DONE. Do not use any other tool."));
  if (!busy.delivered) throw new Error(busy.error ?? "busy send failed");
  step("busy-sent");
  await sleep(2_000);
  // Two followUps buffer in the box; the steer flushes all three immediately.
  const sends = [
    runtime.send(agent, message("queued-1", "Queued marker 1. After the busy turn, reply with exactly: OK")),
    runtime.send(agent, message("queued-2", "Queued marker 2. After the busy turn, reply with exactly: OK")),
    runtime.send(agent, message("steer-1", "Steer marker. Note it and continue your work.", "steer")),
  ];
  step("batch-sent");
  const results = await Promise.all(sends);
  for (const result of results) {
    if (!result.delivered) throw new Error(result.error ?? "batch send was not delivered");
  }
  step("all-delivered");
  // The queued turn has to run too; give it room to settle past the ~20s busy turn.
  await sleep(35_000);
  const lines = (await readFile(agent.childSessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const indexOf = (marker) => lines.findIndex((entry) => entry.type === "custom_message" && String(entry.content).includes(marker));
  const doneIndex = lines.findIndex((entry) => entry.type === "message" && entry.message?.role === "assistant" && JSON.stringify(entry.message).includes("DONE"));
  const positions = { busy: indexOf("sleep 20"), queued1: indexOf("Queued marker 1"), queued2: indexOf("Queued marker 2"), steer: indexOf("Steer marker"), doneReply: doneIndex };
  evidence.positions = positions;
  if (positions.steer === -1 || positions.queued1 === -1 || positions.queued2 === -1 || doneIndex === -1) throw new Error(`missing entries: ${JSON.stringify(positions)}`);
  // All three entries must sit inside the busy turn (before its DONE reply) and be
  // adjacent: the steer flushed the pending batch at its mid-turn boundary, and pi
  // appends the whole injected batch at that boundary.
  const ordered = [positions.queued1, positions.queued2, positions.steer];
  if (!ordered.every((pos) => pos < doneIndex)) throw new Error(`batch did not land mid-turn: ${JSON.stringify(positions)}`);
  if (positions.steer - positions.queued1 !== 2) throw new Error(`batch entries are not adjacent: ${JSON.stringify(positions)}`);
  evidence.verdict = "the steer flushed the whole pending batch into the busy turn as adjacent entries";
} finally {
  await runtime.close(agent).catch(() => undefined);
  await bridge.close().catch(() => undefined);
}
evidence.finishedAt = new Date().toISOString();
console.log(JSON.stringify(evidence, null, 2));
