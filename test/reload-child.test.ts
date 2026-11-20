import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Socket } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import childExtension from "../src/child-extension.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import type { BridgeMessage } from "../src/bridge/protocol.ts";
import { depositMessageBoxHandoff } from "../src/core/message-box-lifecycle.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";
import { CHILD_RELOAD_COMMAND } from "../src/core/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeoutMs) throw new Error("condition not reached"); await sleep(10); }
}
type Handler = (event: unknown, ctx: unknown) => unknown;
type Sent = { content: string; details?: Record<string, unknown> };

/** Generations of one real child extension over a scripted Pi API, against real bridge servers. */
async function childFixture(agentId: string) {
  const dir = await mkdtemp("/tmp/prc-");
  const path = join(dir, "b.sock");
  const server = new BridgeServer({ path });
  const connectionId = `${agentId}-1`;
  const secret = server.authorizeAgentConnection(agentId, connectionId);
  const env = { PI_SUBAGENT_AGENT_ID: agentId, PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: agentId, PI_SUBAGENT_PARENT_PID: String(process.pid), PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!, PI_SUBAGENT_BRIDGE_PATH: path, PI_SUBAGENT_CONNECTION_ID: connectionId, PI_SUBAGENT_BRIDGE_SECRET: secret };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const generation = () => {
    const handlers = new Map<string, Handler[]>();
    const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
    const sent: Sent[] = [];
    childExtension({
      on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerTool() {}, registerMessageRenderer() {},
      registerCommand(name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) { commands.set(name, command); },
      getSessionName: () => `subagent: ${agentId}`, setSessionName() {},
      sendMessage(message: Sent) { sent.push(message); },
    } as unknown as ExtensionAPI);
    const fire = async (name: string, event: unknown, ctx: unknown) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
    return { commands, sent, fire };
  };
  const inbound = (messageId: string, text: string): BridgeMessage => ({ type: "inbound_message", messageId, fromAgentId: "r", toAgentId: agentId, text, delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false });
  const restore = () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } };
  return { dir, path, server, secret, connectionId, generation, inbound, cleanup: async () => { restore(); await server.close(); await rm(dir, { recursive: true, force: true }); } };
}
function baseCtx(dir: string, overrides: Record<string, unknown> = {}) {
  const notices: string[] = [];
  return { notices, ctx: { isIdle: () => true, waitForIdle: async () => {}, abort() {}, shutdown() {}, ui: { notify: (text: string) => notices.push(text), setStatus() {}, setWidget() {} }, sessionManager: { getBranch: () => [], getSessionFile: () => join(dir, "kid.jsonl") }, ...overrides } };
}

test("after the inbox is handed over, an inbound frame reaching the old generation is refused, not acknowledged and dropped", async () => {
  const fx = await childFixture("sealed");
  const first = fx.generation();
  let finishReload!: () => void;
  const reloading = new Promise<void>((resolve) => { finishReload = resolve; });
  const { ctx } = baseCtx(fx.dir, { reload: () => reloading });
  let socket: Socket | undefined;
  fx.server.onMessage((message, from) => { if (message.type === "hello") socket = from; });
  const results: Array<{ messageId: string; accepted: boolean }> = [];
  fx.server.onMessage((message) => { if (message.type === "inbound_result") results.push({ messageId: message.messageId, accepted: message.accepted }); });
  try {
    await fx.server.listen();
    await first.fire("session_start", { reason: "startup" }, ctx);
    await first.commands.get(CHILD_RELOAD_COMMAND)!.handler("", ctx);
    await sleep(50); // handshake done, inbox taken, ctx.reload() still running
    // Bypass the parent's hold, as a stale release would.
    fx.server.send(socket!, fx.inbound("late", "too late"));
    await eventually(() => results.length === 1);
    assert.deepEqual(results, [{ messageId: "late", accepted: false }]);
    assert.equal(first.sent.length, 0);
  } finally { finishReload(); await first.fire("session_shutdown", { reason: "quit" }, ctx).catch(() => {}); await fx.cleanup(); }
});

test("restored inbox items stay ahead of frames the parent replays on reconnect", async () => {
  const fx = await childFixture("order");
  const { ctx } = baseCtx(fx.dir);
  const acks: string[] = [];
  fx.server.onMessage((message) => { if (message.type === "inbound_result" && message.accepted) acks.push(message.messageId); });
  const gen = fx.generation();
  try {
    // The previous generation took OLDER out of its inbox; the parent held NEWER for the reconnect.
    depositMessageBoxHandoff("order", { items: [{ message: { customType: "pi-subagent-message", content: "OLDER", display: false, details: { messageId: "older" } }, deliverAs: "followUp" }], paused: false });
    fx.server.restoreAgentConnection("order", fx.connectionId, fx.secret, [fx.inbound("newer", "NEWER")]);
    await fx.server.listen();
    await gen.fire("session_start", { reason: "reload" }, ctx);
    await eventually(() => gen.sent.length > 0 && acks.length === 1, 3_000);
    await sleep(300); // let the coalescing window close
    const injected = gen.sent.map((message) => message.content).join("\n---\n");
    assert.ok(injected.indexOf("OLDER") >= 0 && injected.indexOf("OLDER") < injected.indexOf("NEWER"), injected);
  } finally { await gen.fire("session_shutdown", { reason: "quit" }, ctx).catch(() => {}); await fx.cleanup(); }
});

test("a read confirmed while both sides reload reaches the next root generation", async () => {
  const fx = await childFixture("both");
  const first = fx.generation();
  let second: ReturnType<typeof fx.generation> | undefined;
  let idleCalls = 0;
  let releaseIdle!: () => void;
  const idleGate = new Promise<void>((resolve) => { releaseIdle = resolve; });
  const newServer = new BridgeServer({ path: fx.path });
  const deliveredOld: string[] = [], deliveredNew: string[] = [];
  fx.server.onMessage((message) => { if (message.type === "delivered") deliveredOld.push(message.messageId); });
  newServer.onMessage((message) => { if (message.type === "delivered") deliveredNew.push(message.messageId); });
  const { ctx } = baseCtx(fx.dir, {
    // The second wait (after the reload handshake) stands for a last turn still running.
    waitForIdle: async () => { if (++idleCalls === 2) await idleGate; },
    reload: async () => {
      await first.fire("session_shutdown", { reason: "reload" }, ctx);
      // The root hands over meanwhile: old generation closes, new one listens with the same credentials.
      await fx.server.close();
      newServer.restoreAgentConnection("both", fx.connectionId, fx.secret, fx.server.takeQueuedFrames("both"));
      await newServer.listen();
      second = fx.generation();
      await second.fire("session_start", { reason: "reload" }, ctx);
    },
  });
  try {
    await fx.server.listen();
    await first.fire("session_start", { reason: "startup" }, ctx);
    fx.server.sendToAgent("both", fx.inbound("m-1", "read me"));
    await eventually(() => first.sent.length === 1); // injected, not yet confirmed
    void first.commands.get(CHILD_RELOAD_COMMAND)!.handler("", ctx);
    await eventually(() => idleCalls === 2); // child reload acknowledged by the root
    assert.equal(await fx.server.announceParentReload(500), true, "the root starts its own reload");
    await first.fire("message_end", { type: "message_end", message: { role: "custom", ...first.sent[0] } }, ctx);
    releaseIdle();
    await eventually(() => deliveredNew.length === 1, 5_000);
    assert.deepEqual(deliveredNew, ["m-1"]);
    assert.deepEqual(deliveredOld, [], "queued while the root was reloading");
  } finally { releaseIdle(); await (second ?? first).fire("session_shutdown", { reason: "quit" }, ctx).catch(() => {}); await newServer.close(); await fx.cleanup(); }
});

test("a child whose retried first connect lands on a reloading parent still releases its restored inbox", async () => {
  const fx = await childFixture("late");
  const { ctx } = baseCtx(fx.dir);
  const gen = fx.generation();
  try {
    depositMessageBoxHandoff("late", { items: [{ message: { customType: "pi-subagent-message", content: "KEPT", display: false, details: { messageId: "kept" } }, deliverAs: "followUp" }], paused: false });
    fx.server.restoreAgentConnection("late", fx.connectionId, fx.secret);
    const starting = gen.fire("session_start", { reason: "reload" }, ctx); // nothing listens yet: ENOENT, retry
    await sleep(80);
    await fx.server.announceParentReload(10);
    await fx.server.listen();
    await starting;
    await eventually(() => gen.sent.length === 1);
    assert.match(gen.sent[0]!.content, /KEPT/);
  } finally { await gen.fire("session_shutdown", { reason: "quit" }, ctx).catch(() => {}); await fx.cleanup(); }
});
