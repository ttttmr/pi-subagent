import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Socket } from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import childExtension from "../src/child-extension.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import type { BridgeMessage } from "../src/bridge/protocol.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

test("child tools release local bridge waits on native turn interruption", async () => {
  const dir = await mkdtemp("/tmp/pi-subagent-child-cancel-");
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const env = {
    PI_SUBAGENT_AGENT_ID: "a", PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: "a", PI_SUBAGENT_PARENT_PID: String(process.pid),
    PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!,
    PI_SUBAGENT_BRIDGE_PATH: server.path, PI_SUBAGENT_CONNECTION_ID: "a-1",
    PI_SUBAGENT_BRIDGE_SECRET: server.authorizeAgentConnection("a", "a-1"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const tools = new Map<string, { execute(id: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> }>();
  childExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
    registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> }) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerMessageRenderer() {},
    getSessionName() { return "a"; },
    setSessionName() {},
  } as unknown as ExtensionAPI);
  try {
    await server.listen();
    await handlers.get("session_start")!({}, {} as ExtensionContext);
    for (const name of ["agent_read", "agent_send"]) {
      let reply: { message: BridgeMessage; socket: Socket } | undefined;
      let received!: () => void;
      const sent = new Promise<void>((resolve) => { received = resolve; });
      const unsubscribe = server.onMessage((message, socket) => {
        if (message.type === "child_action" || message.type === "message") { reply = { message, socket }; received(); }
      });
      const controller = new AbortController();
      const pending = tools.get(name)!.execute("cancel-test", name === "agent_read" ? { agentId: "a" } : { agentId: "r", text: "hello" }, controller.signal);
      const outcome = pending.then(() => "resolved", () => "rejected");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await sent;
        controller.abort(new Error("test cancellation"));
        assert.equal(await Promise.race([outcome, new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting"), 100); })]), "rejected");
      } finally {
        clearTimeout(timer);
        if (reply?.message.type === "child_action") server.send(reply.socket, { type: "child_result", requestId: reply.message.requestId, ok: true, data: {} });
        if (reply?.message.type === "message") server.send(reply.socket, { type: "message_result", messageId: reply.message.messageId, status: "accepted" });
        await outcome;
        unsubscribe();
      }
    }
  } finally {
    await handlers.get("session_shutdown")!({}, {} as ExtensionContext);
    await server.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("a child interrupt request waits longer than an ordinary bridge request", async () => {
  const dir = await mkdtemp("/tmp/pi-subagent-child-timeout-");
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const env = {
    PI_SUBAGENT_AGENT_ID: "a", PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: "a", PI_SUBAGENT_PARENT_PID: String(process.pid),
    PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!,
    PI_SUBAGENT_BRIDGE_PATH: server.path, PI_SUBAGENT_CONNECTION_ID: "a-1",
    PI_SUBAGENT_BRIDGE_SECRET: server.authorizeAgentConnection("a", "a-1"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const tools = new Map<string, { execute(id: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> }>();
  childExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
    registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> }) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, getSessionName() { return "a"; }, setSessionName() {},
  } as unknown as ExtensionAPI);
  const observed: { action: string; timeoutMs: number }[] = [];
  const originalSetTimeout = globalThis.setTimeout;
  try {
    await server.listen();
    await handlers.get("session_start")!({}, {} as ExtensionContext);
    // Record the timeout each bridge request arms, then answer immediately so the tool resolves.
    globalThis.setTimeout = ((handler: () => void, ms?: number) => {
      const timer = originalSetTimeout(handler, ms);
      if (ms && ms >= 30_000) observed.push({ action: "armed", timeoutMs: ms });
      return timer;
    }) as typeof setTimeout;
    const unsubscribe = server.onMessage((message, socket) => {
      if (message.type === "child_action") server.send(socket, { type: "child_result", requestId: message.requestId, ok: true, data: {} });
    });
    await tools.get("agent_interrupt")!.execute("t1", { agentId: "c" }, new AbortController().signal);
    await tools.get("agent_read")!.execute("t2", { agentId: "a" }, new AbortController().signal);
    unsubscribe();
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    await handlers.get("session_shutdown")!({}, {} as ExtensionContext);
    await server.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  // The interrupt must outlast the abort drain budget; an ordinary request keeps the short one.
  assert.ok(observed.some((entry) => entry.timeoutMs > 120_000), `interrupt needs a longer budget, saw ${JSON.stringify(observed)}`);
  assert.ok(observed.some((entry) => entry.timeoutMs === 30_000), `an ordinary request keeps the short budget, saw ${JSON.stringify(observed)}`);
});

test("child accepts a batch then confirms every ID only after native consumption", { timeout: 5000 }, async () => {
  const dir = await mkdtemp("/tmp/pi-subagent-child-inbound-");
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const env = {
    PI_SUBAGENT_AGENT_ID: "a", PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: "a", PI_SUBAGENT_PARENT_PID: String(process.pid),
    PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!,
    PI_SUBAGENT_BRIDGE_PATH: server.path, PI_SUBAGENT_CONNECTION_ID: "a-1",
    PI_SUBAGENT_BRIDGE_SECRET: server.authorizeAgentConnection("a", "a-1"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const injected: { message: Record<string, unknown>; options: Record<string, unknown> }[] = [];
  childExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
    registerTool() {},
    registerCommand() {},
    registerMessageRenderer() {},
    getSessionName() { return "a"; },
    setSessionName() {},
    sendMessage(message: Record<string, unknown>, options: Record<string, unknown>) { injected.push({ message, options }); },
  } as unknown as ExtensionAPI);
  const results: { messageId: string; accepted: boolean }[] = [];
  const delivered: string[] = [];
  let consumed!: () => void;
  const confirmations = new Promise<void>((resolve) => { consumed = resolve; });
  try {
    await server.listen();
    await handlers.get("session_start")!({}, {
      isIdle: () => true,
      sessionManager: { getSessionFile: () => "child.jsonl", getBranch: () => [] },
    } as unknown as ExtensionContext);
    const unsubscribe = server.onMessage((message) => {
      if (message.type === "inbound_result") results.push({ messageId: message.messageId, accepted: message.accepted });
      if (message.type === "delivered") { delivered.push(message.messageId); if (delivered.length === 2) consumed(); }
    });
    // A message addressed to a different agent is refused without touching the session.
    server.sendToAgent("a", { type: "inbound_message", messageId: "bad", fromAgentId: "r", toAgentId: "someone-else", text: "hi", delivery: "followUp", createdAt: "t", expectsReply: false });
    // The addressed ones are injected as pi-subagent-messages and then acknowledged; the
    // injections land when the message-box window flushes, so wait past it.
    server.sendToAgent("a", { type: "inbound_message", messageId: "good", fromAgentId: "r", toAgentId: "a", text: "hello", delivery: "followUp", createdAt: "t", expectsReply: true, replyWithinMs: 60_000 });
    server.sendToAgent("a", { type: "inbound_message", messageId: "good-2", fromAgentId: "r", toAgentId: "a", text: "again", delivery: "followUp", createdAt: "t", expectsReply: false });
    // Poll past the 200ms box window instead of racing a fixed sleep on loaded machines.
    const deadline = Date.now() + 2_000;
    while (injected.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(injected.length, 1);
    assert.deepEqual(delivered, [], "acceptance and injection are not read acknowledgements");
    await handlers.get("message_end")!({ message: { ...injected[0]!.message, role: "custom" } }, { sessionManager: { getSessionFile: () => "child.jsonl" } } as ExtensionContext);
    await confirmations;
    assert.deepEqual(delivered, ["good", "good-2"]);
    unsubscribe();
  } finally {
    await handlers.get("session_shutdown")!({}, {} as ExtensionContext);
    await server.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.deepEqual(results, [{ messageId: "bad", accepted: false }, { messageId: "good", accepted: true }, { messageId: "good-2", accepted: true }]);
  // Both members enter one native queue item; identity/correlation remains in its body.
  assert.equal(injected.length, 1);
  assert.equal(injected[0]!.message.customType, "pi-subagent-message-batch");
  assert.match(String(injected[0]!.message.content), /messageId: good/);
  assert.match(String(injected[0]!.message.content), /expectsReply: true/);
  assert.equal(injected[0]!.options.deliverAs, "followUp");
  assert.equal(injected[0]!.options.triggerTurn, true);
});
