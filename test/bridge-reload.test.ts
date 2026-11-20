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
