import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MessageBox, type BoxedMessage } from "../src/core/message-box.ts";
import { registerMessageBoxLifecycle } from "../src/core/message-box-lifecycle.ts";
import { agentDeliveryMessageIds } from "../src/core/message-batch.ts";

// Also exercise the installed SDK without changing project dependencies.
const sdkEntry = process.env.PI_MESSAGE_BOX_TEST_SDK_ENTRY ?? import.meta.resolve("@earendil-works/pi-coding-agent");
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } = await import(sdkEntry);
const { AssistantMessageEventStream } = await import(import.meta.resolve("@earendil-works/pi-ai"));

function arrival(deliverAs: BoxedMessage["deliverAs"], id: string): BoxedMessage {
  return { deliverAs, message: { customType: "pi-subagent-message", content: `MARKER_${id}`, display: true, details: { messageId: id, replyToMessageId: `request-${id}` } } };
}

async function createHarness(configure?: (pi: ExtensionAPI, box: MessageBox) => void, toolCall = false, failure?: { responses: number; retry?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-message-box-boundary-"));
  const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1024 };
  const requests: string[] = [];
  const consumed: string[] = [];
  const errors: unknown[] = [];
  const injected: Array<{ message: BoxedMessage["message"]; triggerTurn: boolean }> = [];
  let box!: MessageBox;
  let context!: ExtensionContext;
  let release: (() => void) | undefined;
  let requestStarted!: () => void;
  const firstRequest = new Promise<void>((resolve) => { requestStarted = resolve; });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: failure?.retry ?? false, maxRetries: 1, baseDelayMs: 1 } });
  const extension = (pi: ExtensionAPI) => {
    box = new MessageBox((message, options) => {
      injected.push({ message, triggerTurn: options.triggerTurn });
      pi.sendMessage(message, options);
    }, { capacity: 1, isIdle: () => context.isIdle(), onConsumed: (message) => consumed.push(...agentDeliveryMessageIds(message)) });
    pi.on("session_start", (_event, ctx) => { context = ctx; });
    registerMessageBoxLifecycle(pi, () => box);
    configure?.(pi, box);
  };
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, extensionFactories: [extension], noSkills: true, noPromptTemplates: true, noThemes: true, agentsFilesOverride: () => ({ agentsFiles: [] }) });
  await loader.reload();
  const modelRuntime = {
    hasConfiguredAuth: () => true,
    getModel: () => model,
    getPhysicalModel: () => model,
    streamSimple: (_model: unknown, request: unknown, options?: { signal?: AbortSignal }) => {
      if (!options?.signal?.aborted) requests.push(JSON.stringify(request));
      const stream = new AssistantMessageEventStream();
      const complete = (aborted = false) => {
        const failed = !aborted && requests.length <= (failure?.responses ?? 0);
        const callingTool = toolCall && requests.length === 1 && !aborted && !failed;
        const content = callingTool ? [{ type: "toolCall", id: "fixture-tool-call", name: "hold_until_abort", arguments: {} }] : aborted || failed ? [] : [{ type: "text", text: "ok" }];
        const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: aborted ? "aborted" : failed ? "error" : callingTool ? "toolUse" : "stop", ...(failed ? { errorMessage: "503 fixture provider unavailable" } : {}), timestamp: Date.now() };
        if (aborted || failed) stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message } as never);
        else stream.push({ type: "done", reason: "stop", message } as never);
        stream.end();
      };
      if (options?.signal?.aborted) {
        complete(true);
      } else if (requests.length === 1 && !toolCall) {
        let finished = false;
        const finish = (aborted: boolean) => { if (finished) return; finished = true; complete(aborted); };
        release = () => finish(false);
        options?.signal?.addEventListener("abort", () => finish(true), { once: true });
        requestStarted();
      } else complete();
      return stream;
    },
  };
  const { session } = await createAgentSession({ cwd: dir, agentDir: dir, model, thinkingLevel: "off", tools: toolCall ? ["hold_until_abort"] : [], sessionManager: SessionManager.inMemory(dir), settingsManager, resourceLoader: loader, modelRuntime });
  await session.bindExtensions({ mode: "rpc", onError: (error: unknown) => errors.push(error) });
  return {
    session, box, requests, consumed, errors, injected, firstRequest,
    release: () => release?.(),
    async cleanup() { box.dispose(); await session.abort(); session.dispose(); rmSync(dir, { recursive: true, force: true }); },
  };
}

for (const delivery of ["steer", "followUp"] as const) {
  test(`native Escape clear + abort preserves busy ${delivery}, resumes once, and never auto-restarts`, { timeout: 3000 }, async () => {
    const h = await createHarness();
    try {
      const active = h.session.prompt("occupy the recipient");
      await h.firstRequest;
      h.box.enqueue(arrival(delivery, delivery));
      assert.equal(h.box.size, 1);
      assert.equal(h.session.agent.hasQueuedMessages(), false, "custom mail is outside Pi's clearable queue");
      assert.deepEqual(h.consumed, []);
      // Same core operations and order as TUI restoreQueuedMessagesToEditor({abort:true}).
      h.session.clearQueue();
      await h.session.abort();
      await active;
      assert.equal(h.requests.length, 1, "Escape must not launch another request");
      assert.equal(h.box.size, 1, "the unread payload survives");
      assert.deepEqual(h.consumed, []);
      await h.session.prompt("resume after Escape");
      assert.deepEqual(h.consumed, [delivery], "commit reconciliation confirms the original message once");
      const visible = h.session.messages.filter((message: { role: string; content?: unknown }) => message.role === "custom" && message.content === `MARKER_${delivery}`);
      assert.equal(visible.length, 1);
      if (delivery === "steer") assert.ok(h.requests[1]!.includes("MARKER_steer"), "retained steer precedes the resumed first response");
      else {
        assert.equal(h.requests[1]!.includes("MARKER_followUp"), false, "followUp still waits for the resumed run's natural end");
        assert.ok(h.requests[2]!.includes("MARKER_followUp"));
      }
      await h.session.prompt("another ordinary prompt");
      assert.deepEqual(h.consumed, [delivery]);
      assert.equal(h.box.hasUnconfirmed, false);
      assert.deepEqual(h.errors, []);
    } finally { await h.cleanup(); }
  });
}

test("normal busy delivery keeps steer and followUp separate and exposes both in later model requests", { timeout: 3000 }, async () => {
  const h = await createHarness();
  try {
    const active = h.session.prompt("active run");
    await h.firstRequest;
    h.box.enqueue(arrival("followUp", "later"));
    h.box.enqueue(arrival("steer", "urgent"));
    h.release();
    await active;
    assert.equal(h.requests.length, 3);
    assert.ok(h.requests[1]!.includes("MARKER_urgent"));
    assert.equal(h.requests[1]!.includes("MARKER_later"), false);
    assert.ok(h.requests[2]!.includes("MARKER_later"));
    assert.deepEqual(h.consumed, ["urgent", "later"]);
    assert.deepEqual(h.injected.map((call) => call.triggerTurn), [false, false]);
    assert.equal(h.box.hasUnconfirmed, false);
    assert.deepEqual(h.errors, []);
  } finally { await h.cleanup(); }
});

for (const scenario of [
  { name: "retry disabled", responses: 1, retry: false, requests: 2 },
  { name: "retry exhausted", responses: 2, retry: true, requests: 3 },
  { name: "retry succeeds", responses: 1, retry: true, requests: 3 },
]) {
  test(`busy steer reaches a model request after provider error with ${scenario.name}`, { timeout: 3000 }, async () => {
    const h = await createHarness(undefined, false, scenario);
    const retries: Array<{ type: string; success?: boolean }> = [];
    const unsubscribe = h.session.subscribe((event: { type: string; success?: boolean }) => {
      if (event.type === "auto_retry_start" || event.type === "auto_retry_end") retries.push(event);
    });
    try {
      const active = h.session.prompt("the provider will fail");
      await h.firstRequest;
      h.box.enqueue(arrival("steer", "after-error"));
      h.release();
      await active;
      assert.equal(h.requests.length, scenario.requests, "the queued steer must retain its continuation");
      assert.equal(h.requests[0]!.includes("MARKER_after-error"), false);
      assert.ok(h.requests.at(-1)!.includes("MARKER_after-error"), "the message must enter a subsequent model request without external input");
      assert.deepEqual(h.consumed, ["after-error"]);
      assert.equal(h.box.size, 0);
      assert.equal(h.box.hasUnconfirmed, false);
      assert.deepEqual(h.injected.map((call) => call.triggerTurn), [false]);
      assert.equal(retries.filter((event) => event.type === "auto_retry_start").length, scenario.retry ? 1 : 0, "exercise the configured native retry budget");
      if (scenario.name === "retry exhausted") assert.ok(retries.some((event) => event.type === "auto_retry_end" && event.success === false));
      const persisted = h.session.messages.filter((message: { role: string; content?: unknown }) => message.role === "custom" && message.content === "MARKER_after-error");
      assert.equal(persisted.length, 1);
      assert.deepEqual(h.errors, []);
    } finally { unsubscribe(); await h.cleanup(); }
  });
}

test("Escape during a tool retains unread steer even when turn_end outcome is completed", { timeout: 3000 }, async () => {
  let toolStarted!: () => void;
  const runningTool = new Promise<void>((resolve) => { toolStarted = resolve; });
  const h = await createHarness((pi) => {
    pi.registerTool({
      name: "hold_until_abort", label: "Hold", description: "Fixture that waits for cancellation", parameters: Type.Object({}),
      execute: async (_id, _params, signal) => {
        toolStarted();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { content: [{ type: "text", text: "tool cancelled" }], details: {} };
      },
    });
  }, true);
  try {
    const active = h.session.prompt("run the fixture tool");
    await Promise.race([runningTool, active.then(() => assert.fail(`tool was not started: ${JSON.stringify(h.session.messages)}`))]);
    h.box.enqueue(arrival("steer", "during-tool"));
    h.session.clearQueue();
    await h.session.abort();
    await active;
    assert.equal(h.requests.length, 1);
    assert.equal(h.box.size, 1);
    assert.deepEqual(h.consumed, []);
    await h.session.prompt("resume after tool cancellation");
    assert.deepEqual(h.consumed, ["during-tool"]);
    assert.ok(h.requests[1]!.includes("MARKER_during-tool"));
    assert.deepEqual(h.errors, []);
  } finally { await h.cleanup(); }
});

test("late arrivals during settled dispatch share one deferred wake and retain both messages", { timeout: 3000 }, async () => {
  let enqueued = false;
  const h = await createHarness((pi, box) => {
    pi.on("agent_settled", () => {
      if (enqueued) return;
      enqueued = true;
      box.enqueue(arrival("followUp", "late-one"));
      box.enqueue(arrival("followUp", "late-two"));
    });
  });
  try {
    const active = h.session.prompt("settle before the arrivals");
    await h.firstRequest;
    h.release();
    await active;
    await h.session.waitForIdle();
    assert.deepEqual(h.consumed, ["late-one", "late-two"]);
    assert.deepEqual(h.injected.map((call) => call.triggerTurn), [true, false]);
    assert.equal(h.requests.length, 3);
    assert.equal(h.box.hasUnconfirmed, false);
    assert.deepEqual(h.errors, []);
  } finally { await h.cleanup(); }
});

test("a preflight failure leaves the payload recoverable and does not block a later idle arrival", { timeout: 3000 }, async () => {
  const h = await createHarness();
  try {
    const prepare = h.session._prepareRun.bind(h.session);
    let fail = true;
    h.session._prepareRun = async (...args: unknown[]) => {
      if (fail) { fail = false; throw new Error("fixture preflight failed"); }
      return prepare(...args);
    };
    h.box.enqueue(arrival("followUp", "preflight-failed"));
    await h.session.waitForIdle();
    assert.equal(h.box.hasUnconfirmed, true);
    assert.deepEqual(h.consumed, []);
    h.box.enqueue(arrival("steer", "new-arrival"));
    await h.firstRequest;
    h.release();
    await h.session.waitForIdle();
    assert.deepEqual(h.consumed, ["new-arrival", "preflight-failed"]);
    assert.equal(h.box.hasUnconfirmed, false);
    assert.equal(h.errors.length, 1, "the SDK still reports the launch failure");
  } finally { await h.cleanup(); }
});

test("idle arrival starts one real run and retains the native message_end acknowledgement", { timeout: 3000 }, async () => {
  const h = await createHarness();
  try {
    h.box.enqueue(arrival("followUp", "idle"));
    await h.firstRequest;
    h.release();
    await h.session.waitForIdle();
    assert.deepEqual(h.consumed, ["idle"]);
    assert.equal(h.requests.length, 1);
    assert.ok(h.requests[0]!.includes("MARKER_idle"));
    assert.equal(h.box.hasUnconfirmed, false);
    assert.deepEqual(h.errors, []);
  } finally { await h.cleanup(); }
});
