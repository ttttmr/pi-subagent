import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeServer } from "../src/bridge/server.ts";
import { NativeProcessRuntime } from "../src/rpc/agent-runtime.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

/**
 * Real end-to-end verification of the extension's own interrupt path.
 *
 * `NativeProcessRuntime.abort` must pause the child's current turn without clearing its
 * native queue, so a message sent while the child is busy is still read afterwards. This
 * drives a real child process through the real bridge, so it needs a working model:
 *   PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:interrupt-runtime
 */
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the real child interrupt validation (needs a working model)");
  process.exit(0);
}

const model = process.env.PI_SUBAGENT_ACTUAL_MODEL ?? "openai-codex/gpt-5.6-luna";
const [provider, id] = model.includes("/") ? model.split("/", 2) : ["openai-codex", "gpt-5.6-luna"];
const dir = await mkdtemp(join(tmpdir(), "pi-subagent-interrupt-"));
const bridge = new BridgeServer({ path: join(dir, "bridge.sock") });
await bridge.listen();
const agent = {
  agentId: "interrupt-child",
  parentAgentId: "interrupt-root",
  name: "Interrupt queue check",
  rootSessionId: "interrupt-root",
  childSessionFile: join(dir, "child.jsonl"),
  cwd: process.cwd(),
  model: { provider, id },
  thinkingLevel: "medium",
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
const evidence = { model, startedAt: new Date().toISOString(), steps: [] };
const record = (step, detail = {}) => { evidence.steps.push({ step, at: new Date().toISOString(), ...detail }); };
const message = (messageId, text) => ({ messageId, fromAgentId: agent.parentAgentId, toAgentId: agent.agentId, delivery: "followUp", text, status: "accepted", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });

try {
  await runtime.start(agent);
  record("started");

  // 1. Occupy the child with a tool call long enough for the interrupt to land mid-turn.
  const busy = await runtime.send(agent, message("busy", "Run this exact bash command and wait for it to finish: sleep 20. Then reply DONE. Do not use any other tool."));
  if (!busy.delivered) throw new Error(busy.error ?? "busy send failed");
  record("busy-sent", { readConfirmed: busy.readConfirmed });
  // Wait for the child to report activity, which means the turn is actually running.
  const active = await new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(false); } }, 60_000);
    runtime.onLifecycleEvent((event) => {
      if (done || event.type !== "activity" || event.activity === "idle") return;
      done = true; clearTimeout(timer); resolve(true);
    });
  });
  if (!active) throw new Error("the child never reported activity; cannot queue behind a running turn");
  record("busy-active");

  // 2. Queue a marker while the child is busy. This is what the old abort cleared.
  const marker = `RUNTIME_QUEUED_${Date.now()}`;
  const queued = await runtime.send(agent, message("queued", marker));
  if (!queued.delivered) throw new Error(queued.error ?? "queued send failed");
  record("queued", { readConfirmed: queued.readConfirmed });

  // 3. Interrupt through the extension's own path (abort only, no clear_queue).
  // Pi's abort waits for the session to become idle, which includes draining the queue,
  // so this returns once the interrupted turn and the queued turn have both finished.
  const abort = await runtime.abort(agent);
  if (!abort.accepted) throw new Error(abort.error ?? "abort rejected");
  record("aborted", { note: abort.error ?? "settled" });

  // 4. The child must still read the queued marker afterwards.
  let seen = false;
  for (let attempt = 0; attempt < 90 && !seen; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    try { seen = (await readFile(agent.childSessionFile, "utf8")).includes(marker); } catch { /* session file appears after the first turn */ }
  }
  evidence.markerSeen = seen;
  evidence.finishedAt = new Date().toISOString();
  if (!seen) throw new Error(`the queued message ${marker} was not read after the interrupt`);
  evidence.verdict = "the child read the queued message after the extension's interrupt";
  record("consumed", { markerSeen: true });

  await mkdir(join(process.cwd(), ".local/implementation"), { recursive: true });
  await writeFile(join(process.cwd(), `.local/implementation/interrupt-runtime-result-${evidence.startedAt.replaceAll(":", "-")}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.error = String(error);
  console.error(JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
} finally {
  await runtime.close(agent).catch(() => undefined);
  await bridge.close();
}
