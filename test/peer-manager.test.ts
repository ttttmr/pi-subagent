import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentManager } from "../src/core/manager.ts";
import type { AgentRuntime, MessageRecord, OutcomeReceipt, PeerResumedReceipt, RuntimeLifecycleEvent, WatchdogAlertReceipt } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { PeerTransportError } from "../src/peer/protocol.ts";
import type { PeerAckFrame, PeerDeliveredFrame, PeerDroppedFrame, PeerMessageFrame, PeerTransport } from "../src/peer/protocol.ts";
import type { PeerEndpoint } from "../src/peer/endpoint.ts";
import { PeerRateLimiter } from "../src/peer/rate-limit.ts";
import { systemDeadlineScheduler, type DeadlineScheduler } from "../src/core/watchdog.ts";

const KEY_A = "root-session-aaaa";
const KEY_B = "root-session-bbbb";

class RootFake implements AgentRuntime {
  receipts: OutcomeReceipt[] = [];
  alerts: WatchdogAlertReceipt[] = [];
  peerResumed: PeerResumedReceipt[] = [];
  listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  async start() { return { observedAt: new Date().toISOString() }; }
  async send() { return { delivered: true }; }
  async abort() { return { accepted: true, observedAt: new Date().toISOString() }; }
  async close() { return { exited: true, observedAt: new Date().toISOString() }; }
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  emit(event: RuntimeLifecycleEvent) { for (const listener of this.listeners) listener(event); }
  deliverOutcomeReceipt(receipt: OutcomeReceipt) { this.receipts.push(receipt); }
  deliverWatchdogAlert(receipt: WatchdogAlertReceipt) { this.alerts.push(receipt); }
  deliverPeerResumed(receipt: PeerResumedReceipt) { this.peerResumed.push(receipt); }
}

class ManualScheduler implements DeadlineScheduler {
  time = 1_000_000_000_000;
  timers: { at: number; fn: () => void }[] = [];
  now() { return this.time; }
  schedule(fn: () => void, delayMs: number) { const timer = { at: this.time + delayMs, fn }; this.timers.push(timer); return timer; }
  cancel(handle: unknown) { this.timers = this.timers.filter((timer) => timer !== handle); }
  advance(ms: number) { this.time += ms; const due = this.timers.filter((t) => t.at <= this.time); this.timers = this.timers.filter((t) => t.at > this.time); for (const t of due) t.fn(); }
}

interface Side {
  port: FakeNativeStatePort; manager: AgentManager; runtime: RootFake; endpoint: PeerEndpoint; inbox: MessageRecord[];
  admit: { value: string | undefined }; activity: { value: "idle" | "generating" };
}
/** Two roots connected by an in-memory transport that calls the other manager directly. */
function pair(options: { scheduler?: DeadlineScheduler; readConfirmTimeoutMs?: number; limiter?: PeerRateLimiter } = {}) {
  const net = { drop: new Set<string>(), offline: false, frames: [] as string[], failMessage: 0 };
  const sides = {} as { a: Side; b: Side };
  const make = (key: string, agentId: string, name: string, peerSide: () => Side): Side => {
    const port = new FakeNativeStatePort({ rootSessionId: key });
    const runtime = new RootFake();
    const clock = options.scheduler ? { now: () => new Date(options.scheduler!.now()).toISOString() } : undefined;
    const manager = new AgentManager(port, { create: () => runtime }, undefined, clock, options.scheduler ?? systemDeadlineScheduler);
    manager.registerRoot({ agentId, name, cwd: "/work/" + name, childSessionFile: key + ".jsonl" });
    manager.setRuntime(agentId, runtime);
    const inbox: MessageRecord[] = []; const admit = { value: undefined as string | undefined }; const activity = { value: "idle" as "idle" | "generating" };
    const transport: PeerTransport = {
      async message(_peer, frame: PeerMessageFrame) {
        net.frames.push(frame.type);
        if (net.offline) throw new PeerTransportError("offline", "gone");
        if (net.failMessage > 0) { net.failMessage--; throw new PeerTransportError("timeout", "slow"); }
        return peerSide().manager.receivePeer(frame);
      },
      async delivered(_peer, frame: PeerDeliveredFrame) { net.frames.push(frame.type); if (net.drop.has("delivered") || net.offline) throw new PeerTransportError("offline", "lost"); return (await peerSide().manager.handlePeerRequest(frame))!; },
      async dropped(_peer, frame: PeerDroppedFrame) { net.frames.push(frame.type); if (net.offline) throw new PeerTransportError("offline", "gone"); return (await peerSide().manager.handlePeerRequest(frame))!; },
      async resumed(_peer, frame) { net.frames.push(frame.type); if (net.offline) throw new PeerTransportError("offline", "gone"); return (await peerSide().manager.handlePeerRequest(frame))!; },
    };
    const endpoint: PeerEndpoint = {
      transport, local: () => ({ agentId, rootSessionId: key, name, cwd: "/work/" + name }),
      enqueueInbound: (message) => { inbox.push(message); }, activity: () => activity.value, admit: () => admit.value,
      ...(options.limiter ? { limiter: options.limiter } : {}), readConfirmTimeoutMs: options.readConfirmTimeoutMs ?? 50, receiptRetryMs: [0],
      isOnline: async () => !net.offline,
    };
    manager.setPeerEndpoint(endpoint);
    return { port, manager, runtime, endpoint, inbox, admit, activity };
  };
  sides.a = make(KEY_A, "agent-a", "A", () => sides.b);
  sides.b = make(KEY_B, "agent-b", "B", () => sides.a);
  return { ...sides, net };
}
const PEER_B = { agentId: "agent-b", rootSessionId: KEY_B, name: "B", cwd: "/work/B" };
const PEER_A = { agentId: "agent-a", rootSessionId: KEY_A, name: "A", cwd: "/work/A" };
/** What B's session does when it reads a message: the real RootRuntime emits `delivered` through the manager's runtime listener. */
const read = (side: Side, messageId: string, at = new Date().toISOString()) => side.runtime.emit({ type: "delivered", messageId, observation: { observedAt: at } });
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("accepted mirror: both roots hold one record each with opposite directions", async () => {
  const { a, b } = pair();
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "hello", peer: PEER_B });
  assert.equal(result.status, "accepted");
  assert.equal(a.manager.state.getMessage(result.messageId)?.peer?.direction, "outbound");
  const inbound = b.manager.state.getMessage(result.messageId);
  assert.equal(inbound?.peer?.direction, "inbound");
  assert.equal(inbound?.peer?.name, "A");
  assert.equal(b.inbox.length, 1);
  assert.equal(b.inbox[0]!.messageId, result.messageId);
});

test("a read inside the window returns delivered inline with no receipt", async () => {
  const { a, b } = pair({ readConfirmTimeoutMs: 500 });
  const sending = a.manager.sendPeer({ fromAgentId: "agent-a", text: "hi", peer: PEER_B });
  await settle(10);
  const id = b.inbox[0]!.messageId;
  read(b, id);
  const result = await sending;
  assert.equal(result.status, "delivered");
  assert.equal(result.readState, "read");
  await settle();
  assert.equal(a.runtime.receipts.length, 0, "an inline read is receipt-free");
});

test("a read that beats the ack is not lost", async () => {
  const { a, b, net } = pair({ readConfirmTimeoutMs: 500 });
  // B's session reads while B is still answering the frame, i.e. before A receives the ack.
  const original = b.endpoint.enqueueInbound;
  b.endpoint.enqueueInbound = (message) => { original(message); queueMicrotask(() => read(b, message.messageId)); };
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "fast", peer: PEER_B });
  assert.equal(result.status, "delivered");
  void net;
});

test("a late read upgrades to delivered and wakes the sender exactly once", async () => {
  const { a, b } = pair();
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "later", peer: PEER_B });
  assert.equal(result.status, "accepted");
  assert.equal(result.readState, "unconfirmed");
  read(b, result.messageId); await settle();
  read(b, result.messageId); await settle();
  assert.equal(a.manager.state.getMessage(result.messageId)?.status, "delivered");
  assert.equal(a.runtime.receipts.filter((r) => r.outcome === "delivered").length, 1);
  assert.equal(a.runtime.receipts[0]!.peerAgentId, "agent-b");
  assert.equal(a.runtime.receipts[0]!.peerName, "B");
});

test("readState follows the receiver's reported activity", async () => {
  const { a, b } = pair();
  b.activity.value = "generating";
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "busy", peer: PEER_B });
  assert.equal(result.readState, "queued");
});

test("offline peer fails inline and is not retried", async () => {
  const { a, net } = pair();
  net.offline = true;
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /PEER_OFFLINE/);
  assert.equal(net.frames.filter((f) => f === "peer_message").length, 1);
});

test("a transport timeout retries once with the same id and stays idempotent at the receiver", async () => {
  const { a, b, net } = pair();
  net.failMessage = 1;
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "retry", peer: PEER_B });
  assert.equal(result.status, "accepted");
  assert.equal(net.frames.filter((f) => f === "peer_message").length, 2);
  assert.equal(b.inbox.length, 1);
  net.failMessage = 2;
  const unknown = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "retry2", peer: PEER_B });
  assert.equal(unknown.status, "unknown");
  assert.equal(b.inbox.length, 1, "nothing reached the receiver");
});

test("a receiver-side rejection fails the send with the receiver's reason", async () => {
  const { a, b } = pair();
  b.admit.value = "PEER_SHUTTING_DOWN: not accepting";
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /PEER_SHUTTING_DOWN/);
  assert.equal(b.manager.state.getMessages().length, 0);
});

test("a duplicate frame is idempotent and reports the known state without re-enqueueing", async () => {
  const { a, b } = pair();
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "dup", peer: PEER_B });
  const frame: PeerMessageFrame = { type: "peer_message", messageId: result.messageId, fromAgentId: "agent-a", fromRootSessionId: KEY_A, fromName: "A", fromCwd: "/work/A", toAgentId: "agent-b", text: "dup", delivery: "followUp", createdAt: result.createdAt, expectsReply: false };
  assert.equal(b.manager.receivePeer(frame).result, "accepted");
  assert.equal(b.inbox.length, 1);
  read(b, result.messageId); await settle();
  const again = b.manager.receivePeer(frame);
  assert.equal(again.status, "delivered");
  assert.equal(b.inbox.length, 1);
  b.manager.state.markMessageDelivery(result.messageId, "dropped");
  // delivered is terminal-positive and is not overwritten; a fresh id shows dropped never reads accepted.
  const fresh = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "d2", peer: PEER_B });
  b.manager.state.markMessageDelivery(fresh.messageId, "dropped", "PI_SUBAGENT_DROPPED: reader-exited");
  const replay = b.manager.receivePeer({ ...frame, messageId: fresh.messageId, text: "d2", createdAt: fresh.createdAt });
  assert.equal(replay.status, "dropped");
  assert.equal(b.inbox.length, 2);
});

test("conflicting reuse of an id is rejected and leaks nothing", async () => {
  const { a, b } = pair();
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "original secret body", peer: PEER_B });
  const reply = b.manager.receivePeer({ type: "peer_message", messageId: result.messageId, fromAgentId: "agent-a", fromRootSessionId: KEY_A, toAgentId: "agent-b", text: "tampered", delivery: "followUp", createdAt: result.createdAt, expectsReply: false });
  assert.equal(reply.result, "rejected");
  assert.match(reply.error ?? "", /PEER_MESSAGE_ID_CONFLICT/);
  assert.ok(!JSON.stringify(reply).includes("original secret body"));
  assert.equal(b.inbox.length, 1);
});

test("admission gate, wrong target and a throwing enqueue never produce a false accept", async () => {
  const { a, b } = pair();
  const frame = (id: string, over: Partial<PeerMessageFrame> = {}): PeerMessageFrame => ({ type: "peer_message", messageId: id, fromAgentId: "agent-a", fromRootSessionId: KEY_A, toAgentId: "agent-b", text: "x", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false, ...over });
  assert.match(b.manager.receivePeer(frame("m-wrong", { toAgentId: "someone" })).error ?? "", /PEER_TARGET_MISMATCH/);
  b.endpoint.enqueueInbound = () => { throw new Error("session is shutting down"); };
  const ack = b.manager.receivePeer(frame("m-throw"));
  assert.equal(ack.result, "rejected");
  assert.match(ack.error ?? "", /PEER_ENQUEUE_FAILED/);
  assert.equal(b.manager.state.getMessage("m-throw")?.status, "failed", "the record is not left looking accepted");
  void a;
});

test("rate limit rejects with PEER_RATE_LIMITED and a repeat is never counted", async () => {
  const limiter = new PeerRateLimiter(2, 100);
  const { a, b } = pair({ limiter });
  const first = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "1", peer: PEER_B });
  await a.manager.sendPeer({ fromAgentId: "agent-a", text: "2", peer: PEER_B });
  const third = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "3", peer: PEER_B });
  assert.equal(third.status, "failed");
  assert.match(third.error ?? "", /PEER_RATE_LIMITED/);
  const repeat = b.manager.receivePeer({ type: "peer_message", messageId: first.messageId, fromAgentId: "agent-a", fromRootSessionId: KEY_A, fromName: "A", fromCwd: "/work/A", toAgentId: "agent-b", text: "1", delivery: "followUp", createdAt: first.createdAt, expectsReply: false });
  assert.equal(repeat.result, "accepted", "a repeat of an accepted message is not new traffic");
});

test("receipt validation: only a matching outbound peer record may be changed", async () => {
  const { a, b } = pair();
  const sent = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  const base = { type: "peer_delivered" as const, messageId: sent.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", readAt: new Date().toISOString() };
  const bad: Partial<PeerDeliveredFrame>[] = [{ readerAgentId: "intruder" }, { readerRootSessionId: "root-session-evil" }, { toAgentId: "agent-b" }, { messageId: "no-such-message" }];
  for (const change of bad) {
    const ack = await a.manager.handlePeerRequest({ ...base, ...change });
    assert.equal(ack?.result, "rejected", JSON.stringify(change));
  }
  assert.equal(a.manager.state.getMessage(sent.messageId)?.status, "accepted");
  // A tree message and an inbound mirror are never valid targets of a receipt either.
  const inbound = b.inbox[0]!;
  const asInbound = await b.manager.handlePeerRequest({ ...base, messageId: inbound.messageId, readerAgentId: "agent-a", readerRootSessionId: KEY_A, toAgentId: "agent-b" });
  assert.equal(asInbound?.result, "rejected");
  assert.equal(b.manager.state.getMessage(inbound.messageId)?.status, "accepted");
  const ok = await a.manager.handlePeerRequest(base);
  assert.equal(ok?.result, "accepted");
  assert.equal(a.manager.state.getMessage(sent.messageId)?.status, "delivered");
  // A drop notice cannot undo a read.
  const dropped = await a.manager.handlePeerRequest({ type: "peer_dropped", messageId: sent.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", observedAt: new Date().toISOString() });
  assert.equal(dropped?.result, "accepted");
  assert.equal(a.manager.state.getMessage(sent.messageId)?.status, "delivered");
});

test("a dropped notice marks the sender's record dropped and wakes it once", async () => {
  const { a, b } = pair();
  const sent = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", expectsReply: true, peer: PEER_B });
  assert.equal(a.manager.state.getMessage(sent.messageId)?.status, "accepted");
  b.manager.stop("agent-b", "normal");
  await settle();
  const stored = a.manager.state.getMessage(sent.messageId);
  assert.equal(stored?.status, "dropped");
  assert.equal(a.runtime.receipts.filter((r) => r.outcome === "dropped").length, 1);
});

test("lost read receipt: the peer's correlated reply is read evidence and clears the Watchdog", async () => {
  const scheduler = new ManualScheduler();
  const { a, b, net } = pair({ scheduler });
  net.drop.add("delivered");
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "please answer", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  assert.equal(request.status, "accepted");
  read(b, request.messageId); await settle();
  assert.equal(a.manager.state.getMessage(request.messageId)?.readAt, undefined, "the receipt was lost");
  assert.equal(scheduler.timers.length, 1, "the sender's request is timed");
  // B replies through the same peer channel.
  const reply = await b.manager.sendPeer({ fromAgentId: "agent-b", text: "done", replyToMessageId: request.messageId, peer: PEER_A });
  assert.equal(reply.status, "accepted");
  const stored = a.manager.state.getMessage(request.messageId)!;
  assert.equal(stored.status, "delivered");
  assert.ok(stored.readAt && stored.doneAt, "readAt inferred and the request completed");
  assert.equal(scheduler.timers.length, 0, "Watchdog cleared");
  scheduler.advance(10 * 60_000);
  assert.equal(a.runtime.alerts.length, 0);
});

test("sender restart after accept, then the reply arrives: the request still completes", async () => {
  const scheduler = new ManualScheduler();
  const { a, b, net } = pair({ scheduler });
  net.drop.add("delivered");
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  read(b, request.messageId); await settle();
  // A restarts: a fresh manager over the same registry sees the request as unknown.
  a.manager.dispose();
  const runtime = new RootFake();
  const restarted = new AgentManager(a.port, { create: () => runtime }, undefined, { now: () => new Date(scheduler.now()).toISOString() }, scheduler);
  restarted.setRuntime("agent-a", runtime);
  restarted.setPeerEndpoint(a.endpoint);
  assert.equal(restarted.state.getMessage(request.messageId)?.status, "unknown");
  const reply = await b.manager.sendPeer({ fromAgentId: "agent-b", text: "answer", replyToMessageId: request.messageId, peer: PEER_A });
  void reply;
  // b delivers to the *old* manager through the in-memory net; deliver it to the restarted one explicitly.
  const frame: PeerMessageFrame = { type: "peer_message", messageId: reply.messageId, fromAgentId: "agent-b", fromRootSessionId: KEY_B, fromName: "B", toAgentId: "agent-a", text: "answer", delivery: "followUp", createdAt: reply.createdAt, expectsReply: false, replyToMessageId: request.messageId };
  assert.equal(restarted.receivePeer(frame).result, "accepted");
  const stored = restarted.state.getMessage(request.messageId)!;
  assert.equal(stored.status, "delivered");
  assert.ok(stored.doneAt, "completed from the reply alone");
});

test("only the sender is timed: the receiver never alerts, and the sender alerts when no reply comes", async () => {
  const scheduler = new ManualScheduler();
  const { a, b } = pair({ scheduler });
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  assert.equal(scheduler.timers.length, 1, "exactly one timer, on the sender");
  assert.equal(b.manager.state.getMessage(request.messageId)?.expectsReply, true);
  scheduler.advance(61_000);
  await Promise.resolve(); // let the async isOnline hop resolve before asserting
  assert.equal(b.runtime.alerts.length, 0);
  assert.equal(a.runtime.alerts.length, 1);
  assert.match(a.runtime.alerts[0]!.message, /agent_peers/);
  assert.doesNotMatch(a.runtime.alerts[0]!.message, /agent_status/);
  assert.match(a.runtime.alerts[0]!.message, /B/);
  assert.equal(scheduler.timers.length, 1, "the alert renews the same request");
});

test("an offline peer does not renew or alert while it is unreachable", async () => {
  const scheduler = new ManualScheduler();
  const { a, net } = pair({ scheduler });
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  assert.equal(request.status, "accepted");
  net.offline = true; // the receiver crashed: no dropped notice can ever arrive
  scheduler.advance(61_000);
  // The isOnline probe is async; flush enough microtask rounds for .then to run.
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(a.runtime.alerts.length, 0, "an offline peer holds the alert");
  assert.equal(scheduler.timers.length, 1, "the bound still renews; only the alert is held");
  // When the peer comes back the next due cycle fires the alert normally.
  net.offline = false;
  scheduler.advance(61_000);
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  assert.equal(a.runtime.alerts.length, 1);
});

test("peer_resumed announces outstanding expectsReply debts to the senders", async () => {
  const { a, b } = pair();
  // A sent an expectsReply request to B before B went down — B still owes the reply.
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  assert.equal(request.status, "accepted");
  // B restarts: its announcePeerResumed sends peer_resumed to A, naming the messages it still owes.
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-1",
    readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a",
    pendingMessageIds: [request.messageId], observedAt: new Date().toISOString(), peerName: "B",
  });
  assert.equal(resumed?.result, "accepted");
  // The notification reaches the sender's runtime with the pending IDs intact.
  assert.equal(a.runtime.peerResumed.length, 1);
  assert.equal(a.runtime.peerResumed[0]!.peerAgentId, "agent-b");
  assert.deepEqual(a.runtime.peerResumed[0]!.pendingMessageIds, [request.messageId]);
  assert.equal(a.runtime.peerResumed[0]!.peerName, "B");
});

test("peer_resumed rejects forged message ids", async () => {
  const { a } = pair();
  await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-2",
    readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a",
    pendingMessageIds: ["message_does-not-exist"], observedAt: new Date().toISOString(),
  });
  assert.equal(resumed?.result, "rejected");
  assert.match(resumed?.error ?? "", /PEER_RESUMED_INVALID/);
});

test("peer_resumed rejects when peer.agentId does not match", async () => {
  const { a } = pair();
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-3a",
    readerAgentId: "agent-c", readerRootSessionId: KEY_B, toAgentId: "agent-a",
    pendingMessageIds: [request.messageId], observedAt: new Date().toISOString(),
  });
  assert.equal(resumed?.result, "rejected");
});

test("peer_resumed rejects when peer.rootSessionId does not match", async () => {
  const { a } = pair();
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-3b",
    readerAgentId: "agent-b", readerRootSessionId: "root-session-xxxx", toAgentId: "agent-a",
    pendingMessageIds: [request.messageId], observedAt: new Date().toISOString(),
  });
  assert.equal(resumed?.result, "rejected");
});

test("peer_resumed rejects when frame.toAgentId does not match message.fromAgentId", async () => {
  const { a } = pair();
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-3c",
    readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-x",
    pendingMessageIds: [request.messageId], observedAt: new Date().toISOString(),
  });
  assert.equal(resumed?.result, "rejected");
});

test("peer_resumed rejects when a single invalid id poisons the whole frame", async () => {
  const { a } = pair();
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-3d",
    readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a",
    pendingMessageIds: [request.messageId, "message_forge"], observedAt: new Date().toISOString(),
  });
  assert.equal(resumed?.result, "rejected");
});

test("peer_resumed accepts multiple valid ids and notifies the sender once", async () => {
  const { a } = pair();
  const first = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q1", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const second = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q2", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const resumed = await a.manager.handlePeerRequest({
    type: "peer_resumed", messageId: "resume-4",
    readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a",
    pendingMessageIds: [first.messageId, second.messageId], observedAt: new Date().toISOString(), peerName: "B", peerCwd: "/work/B",
  });
  assert.equal(resumed?.result, "accepted");
  assert.equal(a.runtime.peerResumed.length, 1);
  assert.deepEqual(a.runtime.peerResumed[0]!.pendingMessageIds.sort(), [first.messageId, second.messageId].sort());
});

test("a peer send is refused unless the sender is the local root, and tree sends still reject peer ids", async () => {
  const { a } = pair();
  const childRuntime = new RootFake();
  const manager = new AgentManager(new FakeNativeStatePort({ rootSessionId: "tree" }), { create: () => childRuntime });
  manager.registerRoot({ agentId: "r", name: "R", cwd: "/", childSessionFile: "r.jsonl" });
  manager.setRuntime("r", childRuntime);
  manager.state.createAgent({ agentId: "c", name: "C", parentAgentId: "r", cwd: "/", childSessionFile: "c.jsonl" });
  await assert.rejects(manager.sendPeer({ fromAgentId: "c", text: "x", peer: PEER_B }), /PEER_FORBIDDEN/);
  await assert.rejects(manager.send({ fromAgentId: "c", toAgentId: "agent-b", text: "x" }), /AGENT_NOT_FOUND/);
  await assert.rejects(manager.send({ fromAgentId: "r", toAgentId: "agent-b", text: "x" }), /AGENT_NOT_FOUND/);
  void a;
});

test("without an endpoint every peer path is unavailable", async () => {
  const { a } = pair();
  a.manager.setPeerEndpoint(undefined);
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /PEER_DISABLED/);
  assert.equal(a.manager.receivePeer({ type: "peer_message", messageId: "m", fromAgentId: "agent-b", fromRootSessionId: KEY_B, toAgentId: "agent-a", text: "x", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false }).result, "rejected");
});

// ───────────────────────────── review regressions ─────────────────────────────

/** A scripted transport for one sender: each `message` call runs the next step. */
function scripted(steps: ((frame: PeerMessageFrame) => Promise<PeerAckFrame>)[], tail?: (frame: PeerMessageFrame) => Promise<PeerAckFrame>): { transport: PeerTransport; calls: PeerMessageFrame[] } {
  const calls: PeerMessageFrame[] = [];
  return { calls, transport: {
    async message(_peer, frame) { calls.push(frame); const step = steps[calls.length - 1] ?? tail; if (!step) throw new PeerTransportError("timeout", "no step"); return step(frame); },
    async delivered() { throw new PeerTransportError("offline", "n/a"); }, async dropped() { throw new PeerTransportError("offline", "n/a"); },
    async resumed() { throw new PeerTransportError("offline", "n/a"); },
  } };
}
function soloSender(transport: PeerTransport, scheduler?: DeadlineScheduler, readConfirmTimeoutMs = 30) {
  const port = new FakeNativeStatePort({ rootSessionId: KEY_A });
  const runtime = new RootFake();
  const clock = scheduler ? { now: () => new Date(scheduler.now()).toISOString() } : undefined;
  const manager = new AgentManager(port, { create: () => runtime }, undefined, clock, scheduler ?? systemDeadlineScheduler);
  manager.registerRoot({ agentId: "agent-a", name: "A", cwd: "/work/A", childSessionFile: "a.jsonl" });
  manager.setRuntime("agent-a", runtime);
  const endpoint: PeerEndpoint = { transport, local: () => ({ agentId: "agent-a", rootSessionId: KEY_A, name: "A" }), enqueueInbound() {}, activity: () => "idle", admit: () => undefined, readConfirmTimeoutMs, receiptRetryMs: [0], isOnline: async () => true };
  manager.setPeerEndpoint(endpoint);
  return { manager, runtime, port };
}
const okAck = (frame: PeerMessageFrame, extra: Partial<PeerAckFrame> = {}): PeerAckFrame => ({ type: "peer_ack", messageId: frame.messageId, result: "accepted", ...extra });

test("M1: a peer_delivered that beat two lost acks is persisted, not discarded", async () => {
  let sender!: ReturnType<typeof soloSender>;
  const deliverFirst = async (frame: PeerMessageFrame): Promise<PeerAckFrame> => {
    // The receiver read the message and its receipt reached us, then the ack for the message itself was lost.
    const receipt = await sender.manager.handlePeerRequest({ type: "peer_delivered", messageId: frame.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", readAt: new Date().toISOString() });
    assert.equal(receipt?.result, "accepted");
    throw new PeerTransportError("timeout", "ack lost");
  };
  const { transport } = scripted([deliverFirst, deliverFirst]);
  sender = soloSender(transport);
  const result = await sender.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "delivered", "read evidence beats an undecided transport outcome");
  assert.ok(sender.manager.state.getMessage(result.messageId)?.readAt);
});

test("M1: a receipt that arrives with no waiter at all is persisted and wakes the sender once", async () => {
  const { transport } = scripted([], async (frame) => okAck(frame));
  const sender = soloSender(transport);
  const sent = await sender.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(sent.status, "accepted");
  const frame = { type: "peer_delivered" as const, messageId: sent.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", readAt: new Date().toISOString() };
  await sender.manager.handlePeerRequest(frame); await settle();
  await sender.manager.handlePeerRequest(frame); await settle();
  assert.equal(sender.manager.state.getMessage(sent.messageId)?.status, "delivered");
  assert.equal(sender.runtime.receipts.filter((r) => r.outcome === "delivered").length, 1);
});

test("M2: uncertainty is sticky: a possibly-delivered first attempt is never turned into a definite failure by an offline second one", async () => {
  const { transport, calls } = scripted([async () => { throw new PeerTransportError("timeout", "no answer"); }, async () => { throw new PeerTransportError("offline", "gone"); }]);
  const sender = soloSender(transport);
  const result = await sender.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(calls.length, 2);
  assert.equal(result.status, "unknown", "the first attempt may have been accepted");
  assert.notEqual(result.readState, "rejected");
  // A late read can still upgrade it, because unknown is not terminal like failed.
  await sender.manager.handlePeerRequest({ type: "peer_delivered", messageId: result.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", readAt: new Date().toISOString() });
  assert.equal(sender.manager.state.getMessage(result.messageId)?.status, "delivered");
});

test("M2: an invalid answer after connecting is unknown; only a connect-time absence is a definite failure", async () => {
  const unknown = scripted([], async () => { throw new PeerTransportError("invalid", "connection closed without a response"); });
  assert.equal((await soloSender(unknown.transport).manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B })).status, "unknown");
  const absent = scripted([], async () => { throw new PeerTransportError("offline", "ECONNREFUSED"); });
  const result = await soloSender(absent.transport).manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "failed");
  assert.match(result.error ?? "", /PEER_OFFLINE/);
  assert.equal(absent.calls.length, 1, "an absent peer is not retried");
});

test("M5: a receiver that restarted and reports unknown is not rewritten as accepted", async () => {
  const { transport } = scripted([], async (frame) => okAck(frame, { status: "unknown", error: "PEER_UNKNOWN: receiver restarted before the message was read" }));
  const result = await soloSender(transport).manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.equal(result.status, "unknown");
  assert.notEqual(result.readState, "unconfirmed", "must not look like a live queue");
});

test("M5: a stronger read already seen beats an unknown report", async () => {
  let sender!: ReturnType<typeof soloSender>;
  const { transport } = scripted([], async (frame) => {
    await sender.manager.handlePeerRequest({ type: "peer_delivered", messageId: frame.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", readAt: new Date().toISOString() });
    return okAck(frame, { status: "unknown" });
  });
  sender = soloSender(transport);
  assert.equal((await sender.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B })).status, "delivered");
});

test("m3: a peer_ack that names another message is not an answer", async () => {
  const wrong = scripted([], async () => ({ type: "peer_ack", messageId: "totally-unrelated", result: "accepted", status: "delivered", readAt: new Date().toISOString() }));
  const result = await soloSender(wrong.transport).manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  assert.notEqual(result.status, "delivered");
  assert.equal(result.status, "unknown");
});

test("m3: receipt retries stop only on a matching accepted ack", async () => {
  const { a, b } = pair();
  const sent = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  const attempts: string[] = [];
  const responses: PeerAckFrame[] = [
    { type: "peer_ack", messageId: "someone-else", result: "accepted" },
    { type: "peer_ack", messageId: sent.messageId, result: "rejected", error: "PEER_RECEIPT_UNKNOWN" },
    { type: "peer_ack", messageId: sent.messageId, result: "accepted" },
  ];
  b.endpoint.receiptRetryMs = [0, 0, 0, 0];
  b.endpoint.transport = { ...b.endpoint.transport, async delivered(_p, frame) { attempts.push(frame.messageId); return responses[attempts.length - 1] ?? responses.at(-1)!; } };
  read(b, sent.messageId); await settle(60);
  assert.equal(attempts.length, 3, "kept retrying through a mismatched and a rejected ack, stopped on the matching accepted one");
});

test("m3: receipt retry backs off through the schedule and gives up after it", async () => {
  const { a, b } = pair();
  const sent = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  const times: number[] = []; const started = Date.now();
  b.endpoint.receiptRetryMs = [0, 40, 80];
  b.endpoint.transport = { ...b.endpoint.transport, async delivered() { times.push(Date.now() - started); throw new PeerTransportError("offline", "down"); } };
  read(b, sent.messageId); await settle(250);
  assert.equal(times.length, 3, "one attempt per slot, then it stops");
  assert.ok(times[1]! - times[0]! >= 35 && times[2]! - times[1]! >= 75, `spaced by the schedule: ${times.join(",")}`);
  // Retries are bounded by dispose and the flush budget.
  await b.manager.flushPeerReceipts(10);
});

test("m3: dispose cancels pending receipt retries", async () => {
  const { a, b } = pair();
  const sent = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "x", peer: PEER_B });
  let attempts = 0;
  b.endpoint.receiptRetryMs = [0, 60, 120];
  b.endpoint.transport = { ...b.endpoint.transport, async delivered() { attempts++; throw new PeerTransportError("offline", "down"); } };
  read(b, sent.messageId); await settle(20);
  assert.equal(attempts, 1);
  b.manager.dispose(); await settle(220);
  assert.equal(attempts, 1, "no retry fires after dispose");
});

test("m2: a late drop notice for an already-read request keeps its reply Watchdog", async () => {
  const scheduler = new ManualScheduler();
  const { a, b } = pair({ scheduler });
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  read(b, request.messageId); await settle();
  assert.equal(a.manager.state.getMessage(request.messageId)?.status, "delivered");
  assert.equal(scheduler.timers.length, 1, "the request is still waiting for its reply");
  const ack = await a.manager.handlePeerRequest({ type: "peer_dropped", messageId: request.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", observedAt: new Date().toISOString() });
  assert.equal(ack?.result, "accepted");
  assert.equal(a.manager.state.getMessage(request.messageId)?.status, "delivered");
  assert.equal(scheduler.timers.length, 1, "a late drop must not cancel a still-valid reply wait");
  assert.equal(a.runtime.receipts.filter((r) => r.outcome === "dropped").length, 0);
});

test("a dropped notice that applies still disarms and wakes once", async () => {
  const scheduler = new ManualScheduler();
  const { a } = pair({ scheduler });
  const request = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "q", expectsReply: true, replyWithinMs: 60_000, peer: PEER_B });
  const frame = { type: "peer_dropped" as const, messageId: request.messageId, readerAgentId: "agent-b", readerRootSessionId: KEY_B, toAgentId: "agent-a", observedAt: new Date().toISOString() };
  await a.manager.handlePeerRequest(frame); await a.manager.handlePeerRequest(frame); await settle();
  assert.equal(a.manager.state.getMessage(request.messageId)?.status, "dropped");
  assert.equal(scheduler.timers.length, 0);
  assert.equal(a.runtime.receipts.filter((r) => r.outcome === "dropped").length, 1);
});

test("an accepted-but-lost-ack send is idempotent end to end: the receiver is not asked to enqueue twice", async () => {
  const { a, b, net } = pair();
  // The frame reaches B and is accepted, but the first answer never makes it back.
  const original = a.endpoint.transport.message.bind(a.endpoint.transport);
  let calls = 0;
  a.endpoint.transport = { ...a.endpoint.transport, async message(peer, frame) { calls++; const ack = await original(peer, frame); if (calls === 1) throw new PeerTransportError("timeout", "ack lost"); return ack; } };
  const result = await a.manager.sendPeer({ fromAgentId: "agent-a", text: "once", peer: PEER_B });
  assert.equal(calls, 2);
  assert.equal(b.inbox.length, 1, "the repeat was recognised, not re-enqueued");
  assert.equal(result.status, "accepted");
  void net;
});
