import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { spawn } from "node:child_process";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import { peerInfo, peerRequest, peerSocketPath, SocketPeerTransport } from "../src/peer/client.ts";
import { checkPeerDirectory, discoverPeers, listPeerSocketKeys, PeerResolver } from "../src/peer/discovery.ts";
import { isPeerFrame, PeerTransportError } from "../src/peer/protocol.ts";
import type { PeerAckFrame, PeerInfoResultFrame, PeerMessageFrame, PeerRequestFrame, PeerResponseFrame } from "../src/peer/protocol.ts";
import { PeerRateLimiter, SlidingWindowLimiter } from "../src/peer/rate-limit.ts";

const ROOT_A = "root-session-aaaa";
const ROOT_B = "root-session-bbbb";
const messageFrame = (over: Partial<PeerMessageFrame> = {}): PeerMessageFrame => ({
  type: "peer_message", messageId: "m1", fromAgentId: "a", fromRootSessionId: ROOT_A, toAgentId: "b", text: "hi", delivery: "followUp",
  createdAt: "2026-10-13T10:00:00.000Z", expectsReply: false, ...over,
});
function privateDir(): string { const dir = mkdtempSync(join(tmpdir(), "pi-peer-")); chmodSync(dir, 0o700); return dir; }
const info = (rootSessionId: string, agentId = "agent-" + rootSessionId): PeerInfoResultFrame => ({ type: "peer_info_result", agentId, rootSessionId, pid: process.pid, ready: true });

test("peer frame whitelist rejects unknown keys, bad keys, bad times and oversize ids", () => {
  assert.equal(isPeerFrame(messageFrame()), true);
  assert.equal(isPeerFrame({ ...messageFrame(), status: "delivered" }), false, "receiver-owned state must not travel");
  assert.equal(isPeerFrame({ ...messageFrame(), readAt: "2026-10-13T10:00:00.000Z" }), false);
  for (const bad of [{ fromRootSessionId: "../x" }, { fromRootSessionId: "short" }, { createdAt: "yesterday" }, { messageId: "" }, { text: "" }, { delivery: "now" as never }, { replyWithinMs: 5 }]) {
    assert.equal(isPeerFrame({ ...messageFrame(), ...bad }), false, JSON.stringify(bad));
  }
  assert.equal(isPeerFrame({ type: "peer_info", extra: 1 }), false);
  assert.equal(isPeerFrame({ type: "peer_delivered", messageId: "m", readerAgentId: "b", readerRootSessionId: ROOT_B, toAgentId: "a", readAt: "2026-10-13T10:00:00.000Z" }), true);
  assert.equal(isPeerFrame({ type: "peer_delivered", messageId: "m", readerAgentId: "b", readerRootSessionId: ROOT_B, toAgentId: "a" }), false);
  assert.equal(isPeerFrame({ type: "nope" }), false);
});

async function bridgeWithPeer(handler?: (frame: PeerRequestFrame) => Promise<PeerResponseFrame | undefined>) {
  const dir = privateDir();
  const server = new BridgeServer({ path: join(dir, `${ROOT_B}.sock`) });
  if (handler) server.setPeerHandler(handler);
  await server.listen();
  return { dir, server, cleanup: async () => { await server.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a peer request is answered on the bridge socket and never reaches Agent handlers", async () => {
  const seen: PeerRequestFrame[] = [];
  const { dir, server, cleanup } = await bridgeWithPeer(async (frame) => { seen.push(frame); return { type: "peer_ack", messageId: "m1", result: "accepted", activity: "idle" }; });
  let agentFrames = 0;
  server.onMessage(() => agentFrames++);
  try {
    const ack = await peerRequest(peerSocketPath(dir, ROOT_B), messageFrame());
    assert.deepEqual(ack, { type: "peer_ack", messageId: "m1", result: "accepted", activity: "idle" });
    assert.equal(seen.length, 1);
    assert.equal(agentFrames, 0, "peer connections have no agent identity and trigger no onMessage handler");
  } finally { await cleanup(); }
});

test("child authentication through hello is unchanged", async () => {
  const { dir, server, cleanup } = await bridgeWithPeer(async () => undefined);
  const child = new BridgeClient(server.path, "child", server.authorizeAgentConnection("child", "c-1"), "c-1");
  try { await child.connect(); assert.equal(server.isAgentConnected("child", "c-1"), true); child.close(); }
  finally { await cleanup(); }
  void dir;
});

test("an authenticated child connection that sends a peer frame is dropped and its frame never handled", async () => {
  let handled = 0;
  const { server, cleanup } = await bridgeWithPeer(async () => { handled++; return { type: "peer_ack", messageId: "m1", result: "accepted" }; });
  const child = new BridgeClient(server.path, "child", server.authorizeAgentConnection("child", "c-1"), "c-1");
  try {
    await child.connect();
    const closed = new Promise<void>((resolve) => child.onDisconnect(resolve));
    child.send(messageFrame() as never);
    await closed;
    assert.equal(handled, 0);
    assert.equal(server.isAgentConnected("child", "c-1"), false);
  } finally { await cleanup(); }
});

test("a peer connection serves exactly one request even when frames share one chunk", async () => {
  let handled = 0;
  const { dir, cleanup } = await bridgeWithPeer(async () => { handled++; await new Promise((r) => setTimeout(r, 30)); return { type: "peer_ack", messageId: "m1", result: "accepted" }; });
  try {
    const socket = connect(peerSocketPath(dir, ROOT_B));
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    const line = JSON.stringify(messageFrame()) + "\n";
    socket.write(line + line);
    await new Promise<void>((resolve) => socket.on("close", () => resolve()));
    assert.equal(handled, 1);
  } finally { await cleanup(); }
});

test("an invalid peer frame, or no handler, closes the connection without an answer", async () => {
  const none = await bridgeWithPeer();
  try {
    await assert.rejects(peerRequest(peerSocketPath(none.dir, ROOT_B), { type: "peer_info" }, 500), PeerTransportError);
  } finally { await none.cleanup(); }
  let handled = 0;
  const bad = await bridgeWithPeer(async () => { handled++; return undefined; });
  try {
    const socket = connect(peerSocketPath(bad.dir, ROOT_B));
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    socket.write(JSON.stringify({ type: "peer_message", messageId: "m" }) + "\n");
    await new Promise<void>((resolve) => socket.on("close", () => resolve()));
    assert.equal(handled, 0);
  } finally { await bad.cleanup(); }
});

test("a peer connection has a total deadline and releases its slot", async () => {
  const { dir, server, cleanup } = await bridgeWithPeer(() => new Promise(() => {}));
  try {
    const started = Date.now();
    const socket = connect(peerSocketPath(dir, ROOT_B));
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    socket.write(JSON.stringify({ type: "peer_info" }) + "\n");
    await new Promise<void>((resolve) => socket.on("close", () => resolve()));
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4_000 && elapsed < 7_000, `closed after ${elapsed}ms`);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((server as unknown as { sockets: Set<unknown> }).sockets.size, 0);
  } finally { await cleanup(); }
});

test("the connection count falls back after peer requests complete", async () => {
  const { dir, server, cleanup } = await bridgeWithPeer(async () => ({ type: "peer_ack", messageId: "m1", result: "accepted" }));
  try {
    await Promise.all(Array.from({ length: 20 }, () => peerRequest(peerSocketPath(dir, ROOT_B), messageFrame())));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((server as unknown as { sockets: Set<unknown> }).sockets.size, 0);
  } finally { await cleanup(); }
});

test("socket paths come from a validated key, never from frame content", () => {
  assert.throws(() => peerSocketPath("/d", "../escape"), PeerTransportError);
  assert.throws(() => peerSocketPath("/d", "a/b"), PeerTransportError);
  assert.equal(peerSocketPath("/d", ROOT_A), `/d/${ROOT_A}.sock`);
});

test("SocketPeerTransport maps an absent peer to an offline error", async () => {
  const dir = privateDir();
  try {
    const transport = new SocketPeerTransport(dir, 300);
    await assert.rejects(transport.message({ agentId: "x", rootSessionId: ROOT_B }, messageFrame()), (error: PeerTransportError) => error.kind === "offline");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** A bare listener that answers peer_info with a chosen payload, standing in for another root. */
async function fakePeerRoot(dir: string, key: string, reply: (frame: PeerRequestFrame) => PeerResponseFrame | undefined) {
  const server = new BridgeServer({ path: join(dir, `${key}.sock`) });
  server.setPeerHandler(async (frame) => reply(frame));
  await server.listen();
  return server;
}

test("discovery lists live roots, hides itself, dead sockets, mismatched ids, and never deletes files", async () => {
  const dir = privateDir();
  const live = await fakePeerRoot(dir, ROOT_B, () => info(ROOT_B, "root-b-agent"));
  const liar = await fakePeerRoot(dir, "root-session-liar", () => info(ROOT_B));
  const self = await fakePeerRoot(dir, ROOT_A, () => info(ROOT_A));
  // A genuinely stale socket file: a process that bound it and was SIGKILLed (a clean close would unlink it).
  const deadPath = join(dir, "root-session-dead.sock");
  const owner = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(deadPath)}, () => console.log("up")); setInterval(() => {}, 1000)`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve) => owner.stdout.once("data", () => resolve()));
  owner.kill("SIGKILL"); await new Promise((r) => owner.once("exit", r));
  assert.ok((await import("node:fs")).existsSync(deadPath), "fixture: the stale socket file exists");
  writeFileSync(join(dir, "root-session-file.sock"), "not a socket");
  symlinkSync(join(dir, `${ROOT_B}.sock`), join(dir, "root-session-link.sock"));
  writeFileSync(join(dir, "bad name.sock"), "");
  try {
    const keys = listPeerSocketKeys(dir, ROOT_A);
    assert.ok(!keys.includes(ROOT_A) && !keys.includes("root-session-file") && !keys.includes("root-session-link"), "self, plain files and symlinks are never candidates");
    const peers = await discoverPeers(dir, ROOT_A, { probeTimeoutMs: 400 });
    assert.deepEqual(peers.map((p) => p.agentId), ["root-b-agent"]);
    assert.ok(listPeerSocketKeys(dir, ROOT_A).includes("root-session-dead"), "the stale file is a candidate but fails the probe");
    assert.equal((await import("node:fs")).existsSync(deadPath), true, "stale socket files are left alone");
  } finally { await live.close(); await liar.close(); await self.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a root whose agentId differs from its session id (legacy root_ prefix) still resolves", async () => {
  const dir = privateDir();
  const legacy = await fakePeerRoot(dir, ROOT_B, () => info(ROOT_B, `root_${ROOT_B}`));
  try {
    const resolver = new PeerResolver(dir, ROOT_A);
    const peer = await resolver.resolve(`root_${ROOT_B}`);
    assert.equal(peer?.rootSessionId, ROOT_B);
    assert.equal(await resolver.resolve("nobody"), undefined);
  } finally { await legacy.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("resolver cache is bounded and a miss refreshes once", async () => {
  let calls = 0; let now = 0;
  const resolver = new PeerResolver("/d", ROOT_A, () => now, async () => { calls++; return calls === 1 ? [] : [info(ROOT_B, "late")]; });
  assert.equal((await resolver.resolve("late"))?.agentId, "late", "a stale miss triggers one refresh");
  assert.equal(calls, 2);
  await resolver.resolve("late"); assert.equal(calls, 2, "a hit within the cache window does not rescan");
  now = 6_000; await resolver.resolve("late"); assert.equal(calls, 3, "an expired cache rescans");
});

test("peer directory check requires a real, private, own directory", () => {
  const dir = privateDir();
  try {
    assert.deepEqual(checkPeerDirectory(dir), { safe: true });
    chmodSync(dir, 0o755);
    assert.match((checkPeerDirectory(dir) as { reason: string }).reason, /group or others/);
    chmodSync(dir, 0o770);
    assert.equal(checkPeerDirectory(dir).safe, false);
    chmodSync(dir, 0o700);
    assert.match((checkPeerDirectory(dir, (process.getuid?.() ?? 0) + 1) as { reason: string }).reason, /another user/);
    const file = join(dir, "plain"); writeFileSync(file, "");
    assert.match((checkPeerDirectory(file) as { reason: string }).reason, /not a directory/);
    const link = join(dir, "link"); symlinkSync(dir, link);
    assert.match((checkPeerDirectory(link) as { reason: string }).reason, /symlink/);
    assert.equal(checkPeerDirectory(join(dir, "missing")).safe, false);
    mkdirSync(join(dir, "sub"), { mode: 0o700 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rate limiter: per claimed sender, global backstop, bounded table", () => {
  let now = 0;
  const limiter = new PeerRateLimiter(3, 5, 60_000, () => now);
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow("a")), [true, true, true, false]);
  assert.equal(limiter.allow("b"), true);
  assert.equal(limiter.allow("c"), true);
  assert.equal(limiter.allow("d"), false, "forged distinct senders still hit the global cap");
  now = 61_000;
  assert.equal(limiter.allow("a"), true, "the window slides");
  const single = new SlidingWindowLimiter(1, 1000, () => now);
  assert.equal(single.allow(), true); assert.equal(single.allow(), false); now += 1001; assert.equal(single.allow(), true);
  const many = new PeerRateLimiter(20, 100_000, 60_000, () => now);
  let refused = 0;
  for (let i = 0; i < 400; i++) if (!many.allow(`forged-${i}`)) refused++;
  assert.ok(refused > 0, "the sender table cannot grow without bound");
});

// ───────────────────────────── review regressions ─────────────────────────────

test("M3: before a body leaves, the transport re-verifies who is listening and refuses a replaced peer", async () => {
  const dir = privateDir();
  const seen: string[] = [];
  const server = new BridgeServer({ path: join(dir, `${ROOT_B}.sock`) });
  let identity = "root-b-agent";
  server.setPeerHandler(async (frame) => {
    seen.push(`${identity}:${frame.type}`);
    if (frame.type === "peer_info") return info(ROOT_B, identity);
    return { type: "peer_ack", messageId: (frame as PeerMessageFrame).messageId, result: "accepted" };
  });
  await server.listen();
  try {
    const transport = new SocketPeerTransport(dir, 1_000);
    const ack = await transport.message({ agentId: "root-b-agent", rootSessionId: ROOT_B }, messageFrame());
    assert.equal(ack.result, "accepted");
    assert.deepEqual(seen, ["root-b-agent:peer_info", "root-b-agent:peer_message"], "identity is checked first, then the body is sent");
    // The process behind the same socket path is now a different root.
    seen.length = 0; identity = "replacement-root";
    await assert.rejects(transport.message({ agentId: "root-b-agent", rootSessionId: ROOT_B }, messageFrame({ messageId: "m2" })), (error: PeerTransportError) => error.kind === "offline");
    assert.deepEqual(seen, ["replacement-root:peer_info"], "the body never reached the wrong process");
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("M3: a socket path replaced by a symlink or plain file is refused before connecting", async () => {
  const dir = privateDir();
  const target = join(dir, "elsewhere.sock");
  const live = new BridgeServer({ path: target }); live.setPeerHandler(async () => ({ type: "peer_ack", messageId: "m1", result: "accepted" })); await live.listen();
  try {
    symlinkSync(target, join(dir, `${ROOT_B}.sock`));
    const transport = new SocketPeerTransport(dir, 500);
    await assert.rejects(transport.message({ agentId: "x", rootSessionId: ROOT_B }, messageFrame()), (error: PeerTransportError) => error.kind === "offline" && /not a socket/.test(error.message));
    rmSync(join(dir, `${ROOT_B}.sock`)); writeFileSync(join(dir, `${ROOT_B}.sock`), "plain");
    await assert.rejects(transport.message({ agentId: "x", rootSessionId: ROOT_B }, messageFrame()), (error: PeerTransportError) => error.kind === "offline");
  } finally { await live.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("m3: the transport rejects an ack that names a different message", async () => {
  const dir = privateDir();
  const server = new BridgeServer({ path: join(dir, `${ROOT_B}.sock`) });
  server.setPeerHandler(async (frame) => frame.type === "peer_info" ? info(ROOT_B, "b") : { type: "peer_ack", messageId: "unrelated", result: "accepted", status: "delivered" });
  await server.listen();
  try {
    await assert.rejects(new SocketPeerTransport(dir, 1_000).message({ agentId: "b", rootSessionId: ROOT_B }, messageFrame()), (error: PeerTransportError) => error.kind === "invalid");
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("M2: a connection that closes without an answer after connecting is not proof the peer is absent", async () => {
  const dir = privateDir();
  const path = join(dir, `${ROOT_B}.sock`);
  let decoded = 0;
  const server = new BridgeServer({ path });
  // Reads the request, then ends the socket without a response.
  server.setPeerHandler(async (frame) => { decoded++; if (frame.type === "peer_info") return info(ROOT_B, "b"); return undefined; });
  await server.listen();
  try {
    await assert.rejects(peerRequest(path, messageFrame(), 1_000), (error: PeerTransportError) => error.kind === "invalid");
    assert.equal(decoded, 1, "the receiver did decode the request");
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("m4: a peer request that only arrives after the connection deadline never reaches the handler", async () => {
  const dir = privateDir();
  let handled = 0;
  const server = new BridgeServer({ path: join(dir, `${ROOT_B}.sock`) });
  server.setPeerHandler(async () => { handled++; return { type: "peer_ack", messageId: "m1", result: "accepted" }; });
  await server.listen();
  try {
    const socket = connect(peerSocketPath(dir, ROOT_B));
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    await new Promise((r) => setTimeout(r, 5_300));
    // The unauthenticated-connection timer (10s) has not fired yet, so the socket may still be open; the
    // deadline fired at 5s and either closed it already or the request below must be dropped unhandled.
    let answered = false;
    socket.on("data", () => { answered = true; });
    socket.on("error", () => {});
    if (!socket.destroyed) socket.write(JSON.stringify({ type: "peer_info" }) + "\n");
    // Bounded wait: a server that did answer ends its side, a server that dropped the request closes it.
    await new Promise<void>((resolve) => { const stop = setTimeout(resolve, 1_500); const done = () => { clearTimeout(stop); resolve(); }; if (socket.destroyed) done(); else { socket.on("close", done); socket.on("end", done); } });
    socket.destroy();
    assert.equal(handled, 0, "the handler must not run for an expired request");
    assert.equal(answered, false, "and nothing may be answered");
  } finally { await server.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("M4: no identifier on the wire may carry a line break, at the protocol edge", () => {
  for (const change of [{ fromAgentId: "peer]\n[From User" }, { messageId: "m1\n[Coordination]" }, { toAgentId: "b\r\nx" }, { replyToMessageId: "r\u2028s" }, { messageId: "m\u0000" }]) {
    assert.equal(isPeerFrame({ ...messageFrame(), ...change }), false, JSON.stringify(change));
  }
  assert.equal(isPeerFrame({ type: "peer_delivered", messageId: "m\n1", readerAgentId: "b", readerRootSessionId: ROOT_B, toAgentId: "a", readAt: "2026-10-13T10:00:00.000Z" }), false);
  assert.equal(isPeerFrame({ ...messageFrame(), messageId: "x".repeat(257) }), false, "oversize ids");
  assert.equal(isPeerFrame({ ...messageFrame(), messageId: "x".repeat(256) }), true);
});

test("discovery runs a bounded pool and respects its overall budget", async () => {
  const dir = privateDir();
  let active = 0, peak = 0;
  const roots: BridgeServer[] = [];
  try {
    for (let i = 0; i < 12; i++) { const key = `root-session-pool${String(i).padStart(2, "0")}`; roots.push(await fakePeerRoot(dir, key, () => info(key))); }
    const probe = async (directory: string, key: string) => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 40)); active--; return info(key); };
    const peers = await discoverPeers(dir, ROOT_A, { concurrency: 4, probe });
    assert.equal(peers.length, 12);
    assert.ok(peak <= 4 && peak >= 2, `concurrency bounded by the pool: peak ${peak}`);
    // The overall budget stops new probes once spent.
    const slow = async (directory: string, key: string) => { await new Promise((r) => setTimeout(r, 120)); return info(key); };
    const started = Date.now();
    const limited = await discoverPeers(dir, ROOT_A, { concurrency: 2, budgetMs: 250, probe: slow });
    assert.ok(limited.length < 12 && Date.now() - started < 1_500, `budget cut the scan short: ${limited.length} peers in ${Date.now() - started}ms`);
  } finally { for (const r of roots) await r.close(); rmSync(dir, { recursive: true, force: true }); }
});
