import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RpcClient } from "../src/rpc/client.ts";

/**
 * Real native verification for the interrupt contract.
 *
 * The claim under test: an interrupt pauses the current turn but does NOT discard queued
 * inbound messages, so the recipient still reads them afterwards. The old contract ran
 * `clear_queue` before `abort`, which dropped them permanently.
 *
 * This drives a real `pi --mode rpc` process, so it needs a working model and is opt-in:
 *   PI_SUBAGENT_RUN_ACTUAL=1 npm run validate:interrupt
 */
if (process.env.PI_SUBAGENT_RUN_ACTUAL !== "1") {
  console.log("SKIP: set PI_SUBAGENT_RUN_ACTUAL=1 to run the real interrupt/queue validation (needs a working model)");
  process.exit(0);
}

const marker = `QUEUED_AFTER_INTERRUPT_${Date.now()}`;
const controlMarker = `CONTROL_CLEARED_${Date.now()}`;
const model = process.env.PI_SUBAGENT_ACTUAL_MODEL ?? "openai-codex/gpt-5.6-luna";
// Interrupt waits for the child to drain its queue, so the abort request needs its own
// budget; the spawn default also governs ordinary requests and stays shorter.
const ABORT_BUDGET_MS = 90_000;
const spawn = () => RpcClient.spawn({
  command: process.env.PI_SUBAGENT_PI_COMMAND ?? "pi",
  args: ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates", "--no-extensions", "--model", model],
  cwd: process.cwd(),
  timeoutMs: 60_000,
});
const textOf = (message) => {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text").map((block) => block.text).join(" ");
};

/**
 * Drive one real turn: run a long bash call, queue a marker behind it, then run the given
 * teardown, and report whether the marker survived into the conversation.
 */
async function runScenario(markerText, teardown) {
  const client = spawn();
  const steps = [];
  const messages = async () => {
    const response = await client.request({ type: "get_messages" });
    if (!response.success) throw new Error(`get_messages failed: ${response.error}`);
    return response.data?.messages ?? [];
  };
  const state = async () => {
    const response = await client.request({ type: "get_state" });
    if (!response.success) throw new Error(`get_state failed: ${response.error}`);
    return response.data;
  };
  try {
    const prompted = await client.request({ type: "prompt", message: "Run this exact bash command and wait for it to finish: sleep 15. Then reply DONE. Do not use any other tool." });
    if (!prompted.success) throw new Error(`prompt rejected: ${prompted.error}`);
    // Wait until the agent is actually streaming before queueing behind it.
    let streaming = false;
    for (let attempt = 0; attempt < 60 && !streaming; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      streaming = (await state()).isStreaming === true;
    }
    if (!streaming) throw new Error("the agent never started streaming; cannot queue behind a running turn");
    steps.push({ step: "streaming" });
    const queued = await client.request({ type: "follow_up", message: markerText });
    if (!queued.success) throw new Error(`follow_up rejected: ${queued.error}`);
    steps.push({ step: "queued", pending: (await state()).pendingMessageCount });
    await teardown(client);
    steps.push({ step: "torn-down", pendingAfterTeardown: (await state()).pendingMessageCount });
    let seen = false;
    for (let attempt = 0; attempt < 90 && !seen; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      seen = (await messages()).some((message) => textOf(message).includes(markerText));
    }
    const finalState = await state();
    return { steps, markerText, seen, pendingAtEnd: finalState.pendingMessageCount, conversation: (await messages()).map((message) => ({ role: message.role, text: textOf(message).slice(0, 70) })) };
  } finally {
    await client.close().catch(() => undefined);
  }
}

const evidence = { model, marker, controlMarker, startedAt: new Date().toISOString() };

try {
  // The behavior under test: interrupt pauses the turn and keeps queued input.
  const interrupted = await runScenario(marker, async (client) => {
    const aborted = await client.request({ type: "abort" }, ABORT_BUDGET_MS);
    if (!aborted.success) throw new Error(`abort rejected: ${aborted.error}`);
  });
  evidence.interrupt = interrupted;

  // Negative control: the old contract (clear_queue before abort) must NOT deliver the marker.
  // Without this, a passing interrupt check could be passing for the wrong reason.
  const control = await runScenario(controlMarker, async (client) => {
    const cleared = await client.request({ type: "clear_queue" });
    if (!cleared.success) throw new Error(`clear_queue rejected: ${cleared.error}`);
    const aborted = await client.request({ type: "abort" }, ABORT_BUDGET_MS);
    if (!aborted.success) throw new Error(`abort rejected: ${aborted.error}`);
  });
  evidence.control = control;

  if (!interrupted.seen) throw new Error(`interrupt must keep the queued message, but ${marker} was not consumed: ${JSON.stringify(interrupted.conversation)}`);
  if (interrupted.pendingAtEnd !== 0) throw new Error(`queue did not drain after interrupt: pendingMessageCount=${interrupted.pendingAtEnd}`);
  if (control.seen) throw new Error(`control failed: clear_queue+abort must discard ${controlMarker}, but it was consumed`);
  evidence.finishedAt = new Date().toISOString();
  evidence.verdict = "interrupt keeps queued input; clear_queue discards it";

  await mkdir(join(process.cwd(), ".local/implementation"), { recursive: true });
  await writeFile(join(process.cwd(), `.local/implementation/interrupt-queue-result-${evidence.startedAt.replaceAll(":", "-")}.json`), `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.error = String(error);
  console.error(JSON.stringify(evidence, null, 2));
  process.exitCode = 1;
}
