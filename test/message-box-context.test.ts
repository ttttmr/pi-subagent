import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentSession, convertToLlm } from "@earendil-works/pi-coding-agent";
import { agentDeliveryMessageIds } from "../src/core/message-batch.ts";
import { MessageBox } from "../src/core/message-box.ts";

// Resolve the SDK's own agent-core rather than introducing a second version.
const sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const { Agent } = await import(new URL("../node_modules/@earendil-works/pi-agent-core/dist/index.js", sdkEntry).href);
const { AssistantMessageEventStream } = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", sdkEntry).href);

for (const { busy, mixed } of [{ busy: true, mixed: false }, { busy: false, mixed: false }, { busy: true, mixed: true }]) test(`${busy ? "busy" : "idle"}${mixed ? " mixed-mode" : ""} batch members all reach the real agent loop's model context`, async () => {
  const requests: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const firstRequest = new Promise<void>((resolve) => { started = resolve; });
  const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1024 };
  const agent = new Agent({ initialState: { model }, convertToLlm,
    streamFn: (_model: unknown, context: { messages: unknown[] }) => {
      requests.push(JSON.stringify(context.messages));
      const stream = new AssistantMessageEventStream();
      void (async () => {
        if (busy && requests.length === 1) { started(); await gate; }
        const message = { role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() };
        stream.push({ type: "done", reason: "stop", message }); stream.end();
      })();
      return stream;
    } });
  // Use Pi's actual custom-message routing and deferred append, with memory-only persistence.
  const persisted: string[] = [];
  const session = Object.create(AgentSession.prototype) as AgentSession;
  Object.assign(session, { agent, _isAgentRunActive: busy, _pendingCustomMessages: [], _eventListeners: [], sessionManager: { appendCustomMessageEntry: (_type: string, content: string) => persisted.push(content) }, _runAgentPrompt: (message: unknown) => agent.prompt(message) });
  const consumed: string[] = [];
  agent.subscribe((event: { type: string; message?: { customType?: unknown; details?: unknown } }) => {
    if (event.type === "message_end" && event.message) consumed.push(...agentDeliveryMessageIds(event.message));
    if (event.type === "turn_end") (session as unknown as { _flushPendingCustomMessages(): void })._flushPendingCustomMessages();
  });
  const injections: Promise<void>[] = [];
  const box = new MessageBox((message, options) => { injections.push(session.sendCustomMessage(message, options)); }, { windowMs: 10000 });
  try {
    const run = busy ? agent.prompt("begin") : Promise.resolve();
    if (busy) await firstRequest;
    for (const content of ["BATCH_FIRST", "BATCH_LAST"]) box.enqueue({ message: { customType: "pi-subagent-message", content, display: true, details: { messageId: content } }, deliverAs: "followUp" });
    assert.deepEqual(consumed, []);
    if (mixed) box.enqueue({ message: { customType: "pi-subagent-message", content: "URGENT_STEER", display: true, details: { messageId: "urgent" } }, deliverAs: "steer" });
    box.flush();
    if (busy) assert.deepEqual(consumed, [], "enqueue is not consumption");
    release(); await Promise.all(injections); await run;
    if (mixed) {
      assert.match(requests[1]!, /URGENT_STEER/);
      assert.doesNotMatch(requests[1]!, /BATCH_FIRST|BATCH_LAST/, "followUp members must not ride the steering boundary");
    }
    const request = requests[mixed ? 2 : busy ? 1 : 0]!;
    assert.match(request, /BATCH_LAST/, "positive control: the queued last member must reach the model");
    assert.match(request, /BATCH_FIRST/, "non-last members must not merely be appended to history");
    assert.equal(request.split("BATCH_FIRST").length, 2, "first member appears exactly once in provider input");
    assert.equal(request.split("BATCH_LAST").length, 2, "last member appears exactly once in provider input");
    assert.deepEqual(consumed, [...(mixed ? ["urgent"] : []), "BATCH_FIRST", "BATCH_LAST"]);
    assert.deepEqual(persisted, [], "no history-only bypass for any member");
    assert.equal(requests.length, mixed ? 3 : busy ? 2 : 1, "one model turn for the whole batch");
  } finally { release(); box.dispose(); }
});
