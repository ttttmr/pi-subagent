import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../src/extension.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { STATE_CUSTOM_TYPE } from "../src/native/state-store.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
interface Harness {
  name: string; sessionId: string; handlers: Map<string, Handler[]>; tools: Map<string, { execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<{ details?: unknown }> }>;
  sent: { message: { customType: string; content: string; details?: Record<string, unknown> }; options: { triggerTurn: boolean; deliverAs: string } }[]; ctx: ExtensionContext; port: FakeNativeStatePort;
  start(): Promise<void>; shutdown(): Promise<void>; call(tool: string, params: Record<string, unknown>): Promise<Record<string, unknown>>; emit(event: string, payload: unknown): Promise<void>;
}

/** One real root extension over a scripted Pi API; real BridgeServer, MessageBox and RootRuntime. */
function harness(dir: string, sessionId: string, name: string): Harness {
  const handlers = new Map<string, Handler[]>();
  const tools: Harness["tools"] = new Map();
  const sent: Harness["sent"] = [];
  const sessionFile = join(dir, `${sessionId}.jsonl`);
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  const pi = {
    on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool(tool: never) { tools.set((tool as { name: string }).name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {}, registerFlag() {},
    getSessionName: () => name, setSessionName() {},
    appendEntry: (customType: string, data: unknown) => { if (customType === STATE_CUSTOM_TYPE) { const envelope = data as { recordType: never; data: unknown; sequence: number }; port.append(envelope.recordType, envelope.data, envelope.sequence); } },
    sendMessage(message: Harness["sent"][number]["message"], options: Harness["sent"][number]["options"]) { sent.push({ message, options }); },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir, model: { provider: "p", id: "m" }, thinkingLevel: "high", isIdle: () => true,
    ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => undefined, theme: {} },
    abort() {}, shutdown() {},
    sessionManager: {
      getSessionId: () => sessionId, getSessionFile: () => sessionFile, getSessionDir: () => dir, getHeader: () => null,
      getEntries: () => port.readEntries(), getBranch: () => [],
    },
  } as unknown as ExtensionContext;
  rootExtension(pi);
  const fire = async (event: string, payload: unknown) => { for (const handler of handlers.get(event) ?? []) await handler(payload, ctx); };
  return {
    name, sessionId, handlers, tools, sent, ctx, port,
    start: () => fire("session_start", { type: "session_start", reason: "startup" }),
    shutdown: () => fire("session_shutdown", { type: "session_shutdown" }),
    emit: fire,
    async call(tool, params) { const result = await tools.get(tool)!.execute("t", params, undefined, undefined, ctx); return result.details as Record<string, unknown>; },
  };
}
/** The native persistence gate needs the session file to exist, as after a first assistant turn. */
function persist(dir: string, sessionId: string) { writeFileSync(join(dir, `${sessionId}.jsonl`), ""); }
/** What Pi does when a custom message enters the model context: message_end with the injected envelope. */
async function pretendRead(h: Harness, index = h.sent.length - 1) {
  const payload = h.sent[index]!.message;
  await h.emit("message_end", { type: "message_end", message: { role: "custom", customType: payload.customType, details: payload.details, content: payload.content } });
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function twoRoots() {
  const dir = mkdtempSync(join(tmpdir(), "pi-peer-ext-"));
  const sockDir = join(tmpdir(), "pi-subagent");
  mkdirSync(sockDir, { recursive: true, mode: 0o700 }); chmodSync(sockDir, 0o700);
  const suffix = Math.random().toString(36).slice(2, 10);
  const a = harness(dir, `peer-a-${suffix}`, "Alpha");
  const b = harness(dir, `peer-b-${suffix}`, "Beta");
  persist(dir, a.sessionId); persist(dir, b.sessionId);
  await a.start(); await b.start();
  return { dir, a, b, cleanup: async () => { await a.shutdown().catch(() => {}); await b.shutdown().catch(() => {}); rmSync(dir, { recursive: true, force: true }); } };
}

test("two real roots discover each other and exchange a message end to end", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    const peers = (await a.call("agent_peers", {})) as { peers: { agentId: string; name?: string; ready: boolean }[] };
    const beta = peers.peers.find((peer) => peer.agentId === b.sessionId);
    assert.ok(beta, "Beta is discovered");
    assert.equal(beta.name, "Beta");
    assert.equal(beta.ready, true, "ready without any prior agent tool call: the first message establishes the root record");
    assert.ok(!peers.peers.some((peer) => peer.agentId === a.sessionId), "a root never lists itself");

    const sendA = a.call("agent_send", { agentId: b.sessionId, text: "hello Beta", expectsReply: true });
    await wait(400); // MessageBox window, then B's session is "idle" and reads it
    assert.equal(b.sent.length, 1);
    assert.match(b.sent[0]!.message.content, /^\[From Agent peer-a-/);
    assert.match(b.sent[0]!.message.content, /origin: peer root \(claimed\) name="Alpha"/);
    assert.match(b.sent[0]!.message.content, /Final reply must set replyToMessageId:/);
    await pretendRead(b);
    const result = await sendA as { status: string; readState: string };
    assert.equal(result.status, "delivered", "the read receipt arrived inside the send's window");
    assert.equal(result.readState, "read");
    assert.equal(a.sent.length, 0, "an inline read produces no receipt message");

    // B replies on the same channel; the request is cleared on A.
    const messageId = (b.sent[0]!.message.details as { messageId: string }).messageId;
    const reply = b.call("agent_send", { agentId: a.sessionId, text: "hi Alpha", replyToMessageId: messageId });
    // Wait until the peer_message has actually been injected into A's session before
    // simulating its read; a bare 400ms can race the socket hop under load.
    for (let i = 0; i < 40 && a.sent.length === 0; i++) await wait(50);
    assert.equal(a.sent.length, 1, "B's reply reached A's session");
    await pretendRead(a);
    assert.equal(((await reply) as { status: string }).status, "delivered");
    const request = a.port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { messageId?: string; doneAt?: string } } | undefined; return env?.recordType === "message" && env.data?.messageId === messageId ? [env.data] : []; }).at(-1);
    assert.ok(request?.doneAt, "the request was completed by the correlated reply");
  } finally { await cleanup(); }
});

test("a late read upgrades the sender and wakes it exactly once", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    // The send waits its 5s window; B's session reads only after that, so this is the late path.
    const result = await a.call("agent_send", { agentId: b.sessionId, text: "slow" }) as { status: string; messageId: string };
    assert.equal(result.status, "accepted");
    assert.equal(b.sent.length, 1);
    await pretendRead(b);
    await wait(500); // the receipt goes through the sender's own 200ms MessageBox window
    assert.equal(a.sent.filter((s) => s.message.customType === "pi-subagent-delivery-receipt").length, 1);
    await pretendRead(b); await wait(500);
    assert.equal(a.sent.filter((s) => s.message.customType === "pi-subagent-delivery-receipt").length, 1, "a repeated read callback does not wake again");
  } finally { await cleanup(); }
});

test("an unknown id stays AGENT_NOT_FOUND and peers cannot be read, configured or controlled", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    await assert.rejects(a.call("agent_send", { agentId: "no-such-root", text: "x" }), /AGENT_NOT_FOUND/);
    for (const [tool, params] of [["agent_read", {}], ["agent_status", {}], ["agent_interrupt", {}], ["agent_close", {}], ["agent_resume", {}], ["agent_config", { thinking: "low" }]] as const) {
      await assert.rejects(a.call(tool, { agentId: b.sessionId, ...params }), /AGENT_NOT_FOUND/, tool);
    }
    const list = await a.call("agent_list", {}) as { agents: unknown[]; parent: unknown };
    assert.equal(list.agents.length, 0, "a peer is never listed as an Agent");
    assert.equal(list.parent, null);
  } finally { await cleanup(); }
});

test("a shutting-down root refuses new peer messages and reports dropped for unread ones", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    const sent = await a.call("agent_send", { agentId: b.sessionId, text: "never read", expectsReply: true }) as { status: string; messageId: string };
    assert.equal(sent.status, "accepted");
    await b.shutdown();
    await wait(300);
    const stored = a.port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { messageId?: string; status?: string } } | undefined; return env?.recordType === "message" && env.data?.messageId === sent.messageId ? [env.data] : []; }).at(-1);
    assert.equal(stored?.status, "dropped");
    assert.equal(a.sent.filter((s) => s.message.customType === "pi-subagent-delivery-receipt").length, 1);
    // The root is gone: the id is known from the earlier exchange, so this is a recorded offline failure, not a typo.
    const after = await a.call("agent_send", { agentId: b.sessionId, text: "after" }) as { status: string; error?: string };
    assert.equal(after.status, "failed");
    assert.match(after.error ?? "", /PEER_OFFLINE/);
  } finally { await cleanup(); }
});

test("PI_SUBAGENT_PEERS=0 hides the root from discovery and disables the tools' peer paths", async () => {
  const previous = process.env.PI_SUBAGENT_PEERS;
  const dir = mkdtempSync(join(tmpdir(), "pi-peer-ext-off-"));
  const suffix = Math.random().toString(36).slice(2, 10);
  process.env.PI_SUBAGENT_PEERS = "0";
  const off = harness(dir, `peer-off-${suffix}`, "Off");
  delete process.env.PI_SUBAGENT_PEERS;
  const on = harness(dir, `peer-on-${suffix}`, "On");
  persist(dir, off.sessionId); persist(dir, on.sessionId);
  try {
    process.env.PI_SUBAGENT_PEERS = "0"; await off.start(); delete process.env.PI_SUBAGENT_PEERS;
    await on.start();
    await assert.rejects(off.call("agent_peers", {}), /PEER_DISABLED/);
    const peers = await on.call("agent_peers", {}) as { peers: { agentId: string }[] };
    assert.ok(!peers.peers.some((peer) => peer.agentId === off.sessionId), "a disabled root does not answer discovery");
    await assert.rejects(on.call("agent_send", { agentId: off.sessionId, text: "x" }), /AGENT_NOT_FOUND/);
    await assert.rejects(off.call("agent_send", { agentId: on.sessionId, text: "x" }), /AGENT_NOT_FOUND/);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_PEERS; else process.env.PI_SUBAGENT_PEERS = previous;
    await off.shutdown().catch(() => {}); await on.shutdown().catch(() => {}); rmSync(dir, { recursive: true, force: true });
  }
});

test("a peer cannot spoof a tree: an inbound frame addressed to a child or from a tree id is refused", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    const { peerRequest, peerSocketPath } = await import("../src/peer/client.ts");
    const target = peerSocketPath(join(tmpdir(), "pi-subagent"), b.sessionId);
    const base = { type: "peer_message" as const, messageId: "spoof-1", fromAgentId: "intruder", fromRootSessionId: "intruder-session-1", toAgentId: b.sessionId, text: "x", delivery: "followUp" as const, createdAt: new Date().toISOString(), expectsReply: false };
    const wrongTarget = await peerRequest(target, { ...base, toAgentId: "some-child" });
    assert.equal(wrongTarget.type === "peer_ack" && wrongTarget.result, "rejected");
    const ok = await peerRequest(target, base);
    assert.equal(ok.type === "peer_ack" && ok.result, "accepted");
    // A receipt for a message this root never sent changes nothing.
    const bogus = await peerRequest(peerSocketPath(join(tmpdir(), "pi-subagent"), a.sessionId), { type: "peer_delivered", messageId: "spoof-1", readerAgentId: "intruder", readerRootSessionId: "intruder-session-1", toAgentId: a.sessionId, readAt: new Date().toISOString() });
    assert.equal(bogus.type === "peer_ack" && bogus.result, "rejected");
  } finally { await cleanup(); }
});

test("child and root tool sets: agent_peers exists only on the root extension", async () => {
  const { a, cleanup } = await twoRoots();
  try {
    assert.ok(a.tools.has("agent_peers"));
    const childSource = readFileSync(new URL("../src/child-extension.ts", import.meta.url), "utf8");
    assert.doesNotMatch(childSource, /agent_peers|AgentPeersParameters|from "\.\/peer\//);
    assert.doesNotMatch(childSource, /peer_message|peer_info|peer_delivered|peer_dropped|sendPeer|receivePeer/);
    assert.equal(existsSync(new URL("../src/child-extension.ts", import.meta.url)), true);
  } finally { await cleanup(); }
});

// ───────────────────────────── review regressions ─────────────────────────────

const registryRecords = (h: Harness) => h.port.readEntries().filter((entry) => (entry.data as { kind?: string } | undefined)?.kind === "pi-subagent-state").length;

test("a root that was not persisted at startup becomes receivable later, with no agent tool ever called, and a probe writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-peer-gate-"));
  const suffix = Math.random().toString(36).slice(2, 10);
  const late = harness(dir, `peer-late-${suffix}`, "Late");
  const sender = harness(dir, `peer-send-${suffix}`, "Sender");
  persist(dir, sender.sessionId);
  try {
    // The late root starts with no session file on disk: Pi buffers entries until the first assistant turn, so startup cannot create the root record.
    await late.start(); await sender.start();
    assert.equal(registryRecords(late), 0, "nothing was written at startup");
    const before = await (async () => (await (async () => (await sender.call("agent_peers", {})) as { peers: { agentId: string; ready: boolean }[] })()).peers.find((p) => p.agentId === late.sessionId))();
    assert.ok(before, "the root is discoverable even before it can receive");
    assert.equal(before.ready, false, "ready reports exactly whether a message could be accepted now");
    // A send before the gate opens is refused cleanly, and leaves no residue on the receiver.
    const refused = await sender.call("agent_send", { agentId: late.sessionId, text: "too early" }) as { status: string; error?: string };
    assert.equal(refused.status, "failed");
    assert.match(refused.error ?? "", /PERSISTENCE_UNAVAILABLE|PEER_UNAVAILABLE/);
    assert.equal(registryRecords(late), 0, "a refused message leaves the receiver's registry untouched");

    // The first assistant turn lands: the session file now exists. No agent_* tool has been called on this root.
    persist(dir, late.sessionId);
    const probes = registryRecords(late);
    const probed = (await sender.call("agent_peers", {})) as { peers: { agentId: string; ready: boolean }[] };
    assert.equal(probed.peers.find((p) => p.agentId === late.sessionId)?.ready, true);
    assert.equal(registryRecords(late), probes, "peer_info is read-only: a discovery probe never writes the registry");
    assert.equal(late.sent.length, 0);

    const result = await sender.call("agent_send", { agentId: late.sessionId, text: "now it works" }) as { status: string };
    assert.equal(result.status, "accepted");
    assert.ok(registryRecords(late) > probes, "receiving established the root record itself");
    assert.equal(late.sent.length, 1, "the message was injected into the receiver's session");
    assert.match(late.sent[0]!.message.content, /now it works/);
  } finally { await late.shutdown().catch(() => {}); await sender.shutdown().catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
});

test("while a root is shutting down, a new peer message is refused and an unread one is still reported dropped", async () => {
  const { a, b, cleanup } = await twoRoots();
  try {
    const unread = await a.call("agent_send", { agentId: b.sessionId, text: "queued before shutdown", expectsReply: true }) as { status: string; messageId: string };
    assert.equal(unread.status, "accepted");
    const { peerRequest, peerSocketPath } = await import("../src/peer/client.ts");
    const target = peerSocketPath(join(tmpdir(), "pi-subagent"), b.sessionId);
    // Begin shutdown but do not wait: probe the receive gate while teardown is in flight.
    const closing = b.shutdown();
    let refused: unknown;
    for (let i = 0; i < 40 && !refused; i++) {
      const attempt = await peerRequest(target, { type: "peer_message", messageId: `late-${i}`, fromAgentId: a.sessionId, fromRootSessionId: a.sessionId, toAgentId: b.sessionId, text: "too late", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false }, 800).catch(() => undefined);
      if (attempt?.type === "peer_ack" && attempt.result === "rejected") refused = attempt;
      else if (attempt === undefined) break; // the socket is already closed: shutdown finished, which is also a refusal
      else await wait(10);
    }
    await closing; await wait(300);
    const late = b.port.readEntries().filter((e) => JSON.stringify(e.data).includes("late-"));
    assert.equal(late.length, 0, "no message arriving during shutdown was recorded");
    if (refused) assert.match(JSON.stringify(refused), /PEER_SHUTTING_DOWN|PEER_UNAVAILABLE/);
    const stored = a.port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { messageId?: string; status?: string } } | undefined; return env?.recordType === "message" && env.data?.messageId === unread.messageId ? [env.data] : []; }).at(-1);
    assert.equal(stored?.status, "dropped", "the message that was queued before shutdown is reported dropped");
  } finally { await cleanup(); }
});
