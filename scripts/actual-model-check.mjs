import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the single bounded Luna/high validation");
  process.exit(0);
}

const dir = await mkdtemp(join(tmpdir(), "pi-subagent-actual-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const agent = {
  agentId: "actual-luna-high",
  parentAgentId: "actual-root",
  name: "Single model verification",
  rootSessionId: "actual-root",
  childSessionFile: join(dir, "child.jsonl"),
  cwd: process.cwd(),
  model: { provider: "openai-codex", id: "gpt-5.6-luna" },
  thinkingLevel: "high",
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
});
const evidence = { model: agent.model, thinkingLevel: agent.thinkingLevel, startedAt: new Date().toISOString() };
try {
  const observation = await runtime.start(agent);
  if (observation.model?.provider !== agent.model.provider || observation.model.id !== agent.model.id || observation.thinkingLevel !== agent.thinkingLevel) {
    throw new Error(`native metadata mismatch: ${JSON.stringify(observation)}`);
  }
  evidence.observation = observation;
  let settleTimer;
  const settled = new Promise((resolve, reject) => {
    settleTimer = setTimeout(() => reject(new Error("actual model did not settle in 60 seconds")), 60_000);
    runtime.onLifecycleEvent((event) => {
      if (event.type === "settled") { clearTimeout(settleTimer); resolve(event); }
    });
  });
  // Attach rejection handling before send can fail, without dropping the original error.
  settled.catch(() => undefined);
  let result;
  try {
    result = await runtime.send(agent, {
    messageId: "actual-message-1",
    fromAgentId: "actual-root",
    toAgentId: agent.agentId,
    delivery: "followUp",
    text: "Respond with exactly ACTUAL_MODEL_OK and nothing else. Do not use tools.",
    status: "accepted",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
    if (!result.delivered) throw new Error(result.error ?? "delivery failed");
    evidence.delivery = result;
    evidence.settled = await settled;
  } finally { clearTimeout(settleTimer); }
  const entries = (await readFile(agent.childSessionFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  const assistant = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant").at(-1)?.message;
  const text = assistant?.content.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
  if (text !== "ACTUAL_MODEL_OK" || assistant.provider !== agent.model.provider || assistant.model !== agent.model.id) {
    throw new Error(`actual assistant oracle failed: ${JSON.stringify(assistant)}`);
  }
  evidence.assistant = { text, provider: assistant.provider, model: assistant.model };
  evidence.sessionFile = agent.childSessionFile;
  evidence.finishedAt = new Date().toISOString();
  await mkdir(join(process.cwd(), ".local/implementation"), { recursive: true });
  await writeFile(join(process.cwd(), `.local/implementation/actual-model-result-${evidence.startedAt.replaceAll(":", "-")}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} finally {
  await runtime.close(agent).catch(() => undefined);
  await bridge.close();
  // Preserve the native dialogue as evidence; no raw session writes or synthetic assistant entries.
}
