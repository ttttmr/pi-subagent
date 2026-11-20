import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";
import type { BridgeMessage } from "../src/bridge/protocol.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function eventually(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) { if (Date.now() - started > timeoutMs) throw new Error("condition not reached"); await sleep(10); }
}
async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-reload-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
const receipt = (n: number): BridgeMessage => ({ type: "turn_error", toAgentId: "a", childAgentId: "c", error: `e${n}`, observedAt: "t" });
const childMessage = (n: number): BridgeMessage => ({ type: "delivered", messageId: `m${n}`, agentId: "a", observedAt: "t" });

test("credentials survive a reconnect but allow only one live connection", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const secret = server.authorizeAgentConnection("a", "a-1");
  const first = new BridgeClient(server.path, "a", secret, "a-1");
  const second = new BridgeClient(server.path, "a", secret, "a-1");
  const third = new BridgeClient(server.path, "a", secret, "a-1");
  try {
    await server.listen(); await first.connect();
    await assert.rejects(second.connect(), /BRIDGE_AUTH_FAILED/);
    first.close();
    await eventually(() => !server.isAgentConnected("a", "a-1"));
    await third.connect();
    assert.equal(server.isAgentConnected("a", "a-1"), true);
    server.cancelAgentConnection("a", "a-1");
    third.close();
    await eventually(() => !server.isAgentConnected("a", "a-1"));
    await assert.rejects(new BridgeClient(server.path, "a", secret, "a-1").connect(), /BRIDGE_AUTH_FAILED/, "revoked credentials are refused");
  } finally { first.close(); second.close(); third.close(); await server.close(); }
}));

test("a hello naming another protocol version is refused", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const secret = server.authorizeAgentConnection("a", "a-1");
  try {
    await server.listen();
    const reply = await new Promise<string>((resolve) => {
      const socket = connect(server.path);
      let data = "";
      socket.on("data", (chunk) => { data += chunk; });
      socket.on("close", () => resolve(data));
      socket.write(`${JSON.stringify({ type: "hello", agentId: "a", token: secret, connectionId: "a-1", protocol: 999 })}\n`);
    });
    assert.match(reply, /BRIDGE_PROTOCOL_MISMATCH/);
  } finally { await server.close(); }
}));

test("child reload: frames sent after the ack queue and reach the reconnected child in order", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const secret = server.authorizeAgentConnection("a", "a-1");
  let disconnects = 0;
  server.onAgentDisconnect("a", "a-1", () => disconnects++);
  const old = new BridgeClient(server.path, "a", secret, "a-1");
  const fresh = new BridgeClient(server.path, "a", secret, "a-1");
  const seenByOld: string[] = [], seenByFresh: string[] = [];
  old.onMessage((message) => { if (message.type === "turn_error") seenByOld.push(message.error); });
  fresh.onMessage((message) => { if (message.type === "turn_error") seenByFresh.push(message.error); });
  try {
    await server.listen(); await old.connect();
    assert.equal(server.sendToAgent("a", receipt(1)), true);
    assert.equal(await old.beginSelfReload(), true);
    assert.deepEqual(seenByOld, ["e1"], "everything sent before the ack was read");
    assert.equal(server.sendToAgent("a", receipt(2)), true);
    old.close();
    await sleep(50);
    assert.equal(server.isAgentConnected("a", "a-1"), true, "a reloading child still counts as reachable");
    assert.equal(server.sendToAgent("a", receipt(3)), true);
    await fresh.connect();
    await eventually(() => seenByFresh.length === 2);
    assert.deepEqual(seenByFresh, ["e2", "e3"]);
    assert.deepEqual(seenByOld, ["e1"]);
    assert.equal(disconnects, 0);
  } finally { old.close(); fresh.close(); await server.close(); }
}));

test("child reload that never reconnects is reported once the grace period ends", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock"), reconnectGraceMs: 50 });
  const secret = server.authorizeAgentConnection("a", "a-1");
  let disconnects = 0;
  server.onAgentDisconnect("a", "a-1", () => disconnects++);
  const old = new BridgeClient(server.path, "a", secret, "a-1");
  try {
    await server.listen(); await old.connect();
    assert.equal(await old.beginSelfReload(), true);
    old.close();
    await eventually(() => disconnects === 1);
    await sleep(100);
    assert.equal(disconnects, 1);
    assert.equal(server.isAgentConnected("a", "a-1"), false);
    assert.equal(server.sendToAgent("a", receipt(1)), false);
  } finally { old.close(); await server.close(); }
}));

test("a cancelled child reload releases the held frames to the same socket", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const client = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  const seen: string[] = [];
  client.onMessage((message) => { if (message.type === "turn_error") seen.push(message.error); });
  try {
    await server.listen(); await client.connect();
    assert.equal(await client.beginSelfReload(), true);
    server.sendToAgent("a", receipt(1));
    await sleep(30);
    assert.deepEqual(seen, []);
    client.cancelSelfReload();
    await eventually(() => seen.length === 1);
    server.sendToAgent("a", receipt(2));
    await eventually(() => seen.length === 2);
    assert.deepEqual(seen, ["e1", "e2"]);
  } finally { client.close(); await server.close(); }
}));

test("parent reload: the child queues outbound frames and reconnects to the next generation", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const oldServer = new BridgeServer({ path });
  const secret = oldServer.authorizeAgentConnection("a", "a-1");
  let childDisconnects = 0;
  const client = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => true, initialDelayMs: 10 });
  client.onDisconnect(() => childDisconnects++);
  const seenByChild: string[] = [];
  client.onMessage((message) => { if (message.type === "turn_error") seenByChild.push(message.error); });
  const seenByOld: string[] = [], seenByNew: string[] = [];
  oldServer.onMessage((message) => { if (message.type === "delivered") seenByOld.push(message.messageId); });
  const newServer = new BridgeServer({ path });
  newServer.onMessage((message) => { if (message.type === "delivered") seenByNew.push(message.messageId); });
  try {
    await oldServer.listen(); await client.connect();
    client.send(childMessage(1));
    await oldServer.announceParentReload();
    client.send(childMessage(2));
    await sleep(30);
    assert.deepEqual(seenByOld, ["m1"], "frames after the ack wait for the next generation");
    const credentials = oldServer.getAgentCredentials("a")!;
    assert.deepEqual(JSON.parse(JSON.stringify(credentials)), credentials);
    await oldServer.close();
    client.send(childMessage(3));
    newServer.restoreAgentConnection("a", credentials.connectionId, credentials.secret);
    assert.equal(newServer.isAgentConnected("a", "a-1"), true);
    assert.equal(newServer.sendToAgent("a", receipt(1)), true);
    await newServer.listen();
    await eventually(() => seenByNew.length === 2 && seenByChild.length === 1);
    assert.deepEqual(seenByNew, ["m2", "m3"]);
    assert.deepEqual(seenByChild, ["e1"]);
    assert.equal(childDisconnects, 0);
    client.send(childMessage(4));
    await eventually(() => seenByNew.length === 3);
  } finally { client.close(); await oldServer.close(); await newServer.close(); }
}));

test("parent reload with a dead parent, or an unannounced close, is a final disconnect", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  for (const announce of [true, false]) {
    const server = new BridgeServer({ path });
    const client = new BridgeClient(path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1", { canReconnect: () => false });
    let disconnects = 0;
    client.onDisconnect(() => disconnects++);
    await server.listen(); await client.connect();
    if (announce) await server.announceParentReload();
    await server.close();
    await eventually(() => disconnects === 1);
    assert.throws(() => client.send(childMessage(1)), /BRIDGE_DISCONNECTED/);
  }
}));

/** A hand-driven authenticated child connection, for behaviour the real client would never show. */
async function rawChild(path: string, agentId: string, secret: string, connectionId: string) {
  const socket = connect(path);
  const frames: any[] = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) { frames.push(JSON.parse(buffer.slice(0, newline))); buffer = buffer.slice(newline + 1); }
  });
  const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
  send({ type: "hello", agentId, token: secret, connectionId, protocol: 1 });
  await eventually(() => frames.some((frame) => frame.type === "hello_ack"));
  return { socket, frames, send };
}

test("a child reload without a timely ack sends a cancel, so the parent never keeps holding", async () => withDir(async (dir) => {
  const { createServer } = await import("node:net");
  const received: string[] = [];
  // A parent that authenticates but never acknowledges the reload request.
  const parent = createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline)); buffer = buffer.slice(newline + 1);
        received.push(frame.type);
        if (frame.type === "hello") socket.write(`${JSON.stringify({ type: "hello_ack", connectionId: frame.connectionId })}\n`);
      }
    });
  });
  const path = join(dir, "raw.sock");
  await new Promise<void>((resolve) => parent.listen(path, resolve));
  const client = new BridgeClient(path, "a", "secret", "a-1");
  try {
    await client.connect();
    assert.equal(await client.beginSelfReload(100), false);
    await eventually(() => received.includes("reload_cancelled"));
    assert.deepEqual(received, ["hello", "reloading", "reload_cancelled"]);
  } finally { client.close(); await new Promise((resolve) => parent.close(resolve)); }
}));

test("a hold on a connected child outlives the grace period; only its cancel or reconnect releases it", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock"), reconnectGraceMs: 60 });
  await server.listen();
  const raw = await rawChild(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  let disconnects = 0;
  server.onAgentDisconnect("a", "a-1", () => disconnects++);
  try {
    raw.send({ type: "reloading" });
    await eventually(() => raw.frames.some((frame) => frame.type === "reloading_ack"));
    assert.equal(server.sendToAgent("a", receipt(1)), true);
    // The child may have handed its inbox over already: frames on this link would land in a sealed box.
    await sleep(150);
    assert.equal(raw.frames.some((frame) => frame.type === "turn_error"), false, "still held after the grace period");
    assert.equal(disconnects, 0);
    raw.send({ type: "reload_cancelled" });
    await eventually(() => raw.frames.some((frame) => frame.type === "turn_error" && frame.error === "e1"));
  } finally { raw.socket.destroy(); await server.close(); }
}));

test("a held child whose link closes after the grace period is reported lost once", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock"), reconnectGraceMs: 60 });
  await server.listen();
  const raw = await rawChild(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  let disconnects = 0;
  server.onAgentDisconnect("a", "a-1", () => disconnects++);
  try {
    raw.send({ type: "reloading" });
    await eventually(() => raw.frames.some((frame) => frame.type === "reloading_ack"));
    await sleep(100);
    raw.socket.destroy();
    await eventually(() => disconnects === 1);
    await sleep(100);
    assert.equal(disconnects, 1);
  } finally { await server.close(); }
}));

test("announceParentReload reports a connection that does not acknowledge, and asks late joiners", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const secretB = server.authorizeAgentConnection("b", "b-1");
  const a = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1", { canReconnect: () => true });
  try {
    await server.listen(); await a.connect();
    const raw = await rawChild(server.path, "b", secretB, "b-1");
    assert.equal(await server.announceParentReload(100), false, "b never acknowledged");
    raw.send({ type: "parent_reloading_ack" });
    await sleep(20);
    assert.equal(await server.announceParentReload(100), true);
    assert.equal(raw.frames.filter((frame) => frame.type === "parent_reloading").length, 1, "an acknowledged connection is not asked again");
    const c = new BridgeClient(server.path, "c", server.authorizeAgentConnection("c", "c-1"), "c-1", { canReconnect: () => true });
    await c.connect();
    assert.equal(await server.announceParentReload(500), true, "a child that connected later is asked too");
    c.close(); raw.socket.destroy();
  } finally { a.close(); await server.close(); }
}));

test("frames held for a reloading child move to the next root generation ahead of newer ones", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const oldServer = new BridgeServer({ path });
  const secret = oldServer.authorizeAgentConnection("a", "a-1");
  const client = new BridgeClient(path, "a", secret, "a-1");
  const seen: string[] = [];
  const fresh = new BridgeClient(path, "a", secret, "a-1");
  fresh.onMessage((message) => { if (message.type === "turn_error") seen.push(message.error); });
  const newServer = new BridgeServer({ path });
  try {
    await oldServer.listen(); await client.connect();
    assert.equal(await client.beginSelfReload(), true);
    oldServer.sendToAgent("a", receipt(1));
    client.close();
    const queued = oldServer.takeQueuedFrames("a");
    assert.deepEqual(JSON.parse(JSON.stringify(queued)), queued);
    await oldServer.close();
    newServer.restoreAgentConnection("a", "a-1", secret, queued);
    newServer.sendToAgent("a", receipt(2));
    await newServer.listen(); await fresh.connect();
    await eventually(() => seen.length === 2);
    assert.deepEqual(seen, ["e1", "e2"]);
  } finally { client.close(); fresh.close(); await oldServer.close(); await newServer.close(); }
}));

test("revoking credentials ends the live connection after what was already written and ignores later frames", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const raw = await (async () => { await server.listen(); return rawChild(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1"); })();
  const routed: string[] = [];
  server.onMessage((message) => { if (message.type === "delivered") routed.push(message.messageId); });
  try {
    server.sendToAgent("a", { type: "close_request" });
    server.cancelAgentConnection("a", "a-1");
    raw.send({ type: "delivered", messageId: "late", agentId: "a", observedAt: "t" });
    const ended = await new Promise<boolean>((resolve) => { raw.socket.once("end", () => resolve(true)); setTimeout(() => resolve(false), 1_000); });
    assert.equal(ended, true);
    assert.ok(raw.frames.some((frame) => frame.type === "close_request"), "the close_request still arrived");
    await sleep(30);
    assert.deepEqual(routed, []);
    assert.equal(server.isAgentConnected("a", "a-1"), false);
  } finally { raw.socket.destroy(); await server.close(); }
}));

test("a retrying first connect waits for a reloading parent, and fails over to parent loss otherwise", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const server = new BridgeServer({ path });
  const secret = server.authorizeAgentConnection("a", "a-1");
  const patient = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => true, initialDelayMs: 10 });
  const connecting = patient.connect(500, { retry: true });
  await sleep(150);
  await server.listen();
  await connecting;
  assert.equal(server.isAgentConnected("a", "a-1"), true);
  patient.close();
  await server.close();

  for (const options of [{ retry: true, canReconnect: false }, { retry: false, canReconnect: true }]) {
    let lost = 0;
    const client = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => options.canReconnect, initialDelayMs: 10 });
    client.onDisconnect(() => lost++);
    await assert.rejects(client.connect(200, { retry: options.retry }));
    assert.equal(lost, 1, `final failure fires parent loss (${JSON.stringify(options)})`);
  }
}));

test("a child joining after the announcement is told at once, even in the hello reply, and follows to the next root", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const oldServer = new BridgeServer({ path });
  const secret = oldServer.authorizeAgentConnection("a", "a-1");
  const newServer = new BridgeServer({ path });
  const seen: string[] = [];
  newServer.onMessage((message) => { if (message.type === "delivered") seen.push(message.messageId); });
  const client = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => true, initialDelayMs: 10 });
  let lost = 0;
  client.onDisconnect(() => lost++);
  try {
    await oldServer.listen();
    assert.equal(await oldServer.announceParentReload(50), true, "nobody to ask yet");
    await client.connect(); // hello_ack and parent_reloading arrive back to back
    client.send(childMessage(1));
    assert.equal(await oldServer.announceParentReload(500), true, "the late joiner acknowledged");
    oldServer.freezeAdmission();
    await oldServer.close();
    newServer.restoreAgentConnection("a", "a-1", secret);
    await newServer.listen();
    await eventually(() => seen.length === 1);
    assert.deepEqual(seen, ["m1"]);
    assert.equal(lost, 0, "a reload, not a parent death");
  } finally { client.close(); await oldServer.close(); await newServer.close(); }
}));

test("a frozen generation refuses a new connection retryably; the child reaches the next generation", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const oldServer = new BridgeServer({ path });
  const secret = oldServer.authorizeAgentConnection("a", "a-1");
  await oldServer.listen();
  oldServer.freezeAdmission();
  const client = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => true, initialDelayMs: 10 });
  const connecting = client.connect(500, { retry: true });
  await sleep(80);
  await oldServer.close();
  const newServer = new BridgeServer({ path });
  newServer.restoreAgentConnection("a", "a-1", secret);
  await newServer.listen();
  try {
    await connecting;
    assert.equal(newServer.isAgentConnected("a", "a-1"), true);
  } finally { client.close(); await newServer.close(); }
}));

test("a retried first connect that lands on a reloading parent is a success", async () => withDir(async (dir) => {
  const path = join(dir, "b.sock");
  const server = new BridgeServer({ path });
  const secret = server.authorizeAgentConnection("a", "a-1");
  const client = new BridgeClient(path, "a", secret, "a-1", { canReconnect: () => true, initialDelayMs: 10 });
  try {
    const connecting = client.connect(500, { retry: true }); // ENOENT first: nothing listens yet
    await sleep(60);
    await server.announceParentReload(10); // the parent is already reloading when the child gets through
    await server.listen();
    await connecting;
    assert.equal(server.isAgentConnected("a", "a-1"), true);
  } finally { client.close(); await server.close(); }
}));

test("frames carried over from a previous generation go out before replies to frames replayed in the same read", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const secret = server.authorizeAgentConnection("a", "a-1");
  const seen: string[] = [];
  server.onMessage((message) => { if (message.type === "delivered") seen.push(message.messageId); });
  // Held for the reconnect: replayed right after hello_ack, in the same read.
  server.restoreAgentConnection("a", "a-1", secret, [receipt(1)]);
  const client = new BridgeClient(server.path, "a", secret, "a-1");
  client.preloadOutbound([childMessage(1)]);
  client.onMessage((message) => { if (message.type === "turn_error") client.send(childMessage(2)); });
  try {
    await server.listen(); await client.connect();
    await eventually(() => seen.length === 2);
    assert.deepEqual(seen, ["m1", "m2"]);
  } finally { client.close(); await server.close(); }
}));

test("while the parent reloads, a reply to its own request goes out at once; reads and requests wait", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock") });
  const client = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1", { canReconnect: () => true });
  const seen: string[] = [];
  server.onMessage((message) => { if (message.type === "inbound_result" || message.type === "delivered") seen.push(message.type); });
  try {
    await server.listen(); await client.connect();
    assert.equal(await server.announceParentReload(500), true);
    client.send(childMessage(1));
    client.send({ type: "inbound_result", messageId: "first", accepted: true });
    await eventually(() => seen.length === 1);
    await sleep(30);
    assert.deepEqual(seen, ["inbound_result"], "the old generation's in-flight create completes; the read waits for the next one");
  } finally { client.close(); await server.close(); }
}));

test("a child reload that stalls with its link open is reported once and refuses new frames, keeping what it holds", async () => withDir(async (dir) => {
  const server = new BridgeServer({ path: join(dir, "b.sock"), reconnectGraceMs: 60 });
  await server.listen();
  const raw = await rawChild(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  let stalls = 0;
  server.onAgentReloadStalled("a", "a-1", () => stalls++);
  try {
    raw.send({ type: "reloading" });
    await eventually(() => raw.frames.some((frame) => frame.type === "reloading_ack"));
    assert.equal(server.sendToAgent("a", receipt(1)), true);
    await eventually(() => stalls === 1);
    assert.equal(server.sendToAgent("a", receipt(2)), false, "refused once stalled");
    raw.send({ type: "reload_cancelled" });
    await eventually(() => raw.frames.some((frame) => frame.type === "turn_error"));
    assert.deepEqual(raw.frames.filter((frame) => frame.type === "turn_error").map((frame) => frame.error), ["e1"]);
    assert.equal(server.sendToAgent("a", receipt(3)), true, "a cancel ends the stall");
    assert.equal(stalls, 1);
  } finally { raw.socket.destroy(); await server.close(); }
}));
