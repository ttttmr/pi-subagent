import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Socket } from "node:net";
import { BridgeClient, BridgeServer } from "../src/bridge/server.ts";

test("bridge evidence stays server-side and is scoped to authenticated Agent and generation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const a = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  const b = new BridgeClient(server.path, "b", server.authorizeAgentConnection("b", "b-1"), "b-1");
  let wrongGeneration = 0;
  let wrongAgent = 0;
  let broadcast = 0;
  server.onAgentMessage("a", "old", () => wrongGeneration++);
  server.onAgentMessage("b", "a-1", () => wrongAgent++);
  b.onMessage((message) => { if (message.type === "delivered") broadcast++; });
  try {
    await server.listen();
    await a.connect();
    await b.connect();
    const evidence = new Promise<void>((resolve) => server.onAgentMessage("a", "a-1", (message) => {
      if (message.type === "delivered") resolve();
    }));
    a.send({ type: "delivered", agentId: "a", messageId: "m1", observedAt: new Date().toISOString(), sessionFile: "a.jsonl" });
    await evidence;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(wrongGeneration, 0);
    assert.equal(wrongAgent, 0);
    assert.equal(broadcast, 0);
    assert.equal(server.isAgentConnected("a", "a-1"), true);
  } finally {
    a.close(); b.close(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("authenticated child observes bridge disconnect without a pending request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-disconnect-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const child = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  try {
    await server.listen(); await child.connect();
    const disconnected = new Promise<void>((resolve) => child.onDisconnect(resolve));
    const serverObserved = new Promise<void>((resolve) => server.onAgentDisconnect("a", "a-1", resolve));
    await server.close();
    await disconnected;
    await serverObserved;
    assert.throws(() => child.send({ type: "close", agentId: "a", reason: "normal" }), /BRIDGE_DISCONNECTED/);
  } finally { child.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("late replies to an exited authenticated caller are safely undeliverable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-late-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const child = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  const peer = new Promise<Socket>((resolve) => server.onMessage((message, socket) => {
    if (message.type === "hello") resolve(socket);
  }));
  const reply = { type: "error", code: "LATE_RESULT", message: "caller has exited" } as const;
  const unauthenticated = new Socket();
  try {
    await server.listen(); await child.connect();
    const socket = await peer;
    const closed = new Promise<void>((resolve) => socket.once("close", resolve));
    child.close();
    await closed;
    assert.equal(server.send(socket, reply), false);
    assert.throws(() => server.send(unauthenticated, reply), /BRIDGE_SOCKET_UNAUTHENTICATED/);
  } finally {
    unauthenticated.destroy(); child.close(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("delivery receipts reach only the addressed authenticated sender", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-receipt-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const a = new BridgeClient(server.path, "a", server.authorizeAgentConnection("a", "a-1"), "a-1");
  const b = new BridgeClient(server.path, "b", server.authorizeAgentConnection("b", "b-1"), "b-1");
  let toB = 0;
  try {
    await server.listen(); await a.connect(); await b.connect();
    b.onMessage((message) => { if (message.type === "delivery_receipt") toB++; });
    const received: string[] = [];
    a.onMessage((message) => { if (message.type === "delivery_receipt") received.push(message.outcome); });
    assert.equal(server.sendToAgent("a", { type: "delivery_receipt", messageId: "m1", toAgentId: "a", peerAgentId: "b", outcome: "dropped", observedAt: "t", error: "PI_SUBAGENT_DROPPED: reader-exited" }), true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(received, ["dropped"]);
    assert.equal(toB, 0);
    assert.equal(server.sendToAgent("missing", { type: "delivery_receipt", messageId: "m2", toAgentId: "missing", peerAgentId: "b", outcome: "delivered", observedAt: "t" }), false);
  } finally { a.close(); b.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test("duplicate credentials fail promptly without displacing the authenticated child", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-auth-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const secret = server.authorizeAgentConnection("a", "a-1");
  const child = new BridgeClient(server.path, "a", secret, "a-1");
  const duplicate = new BridgeClient(server.path, "a", secret, "a-1");
  try {
    await server.listen();
    await child.connect();
    await assert.rejects(duplicate.connect(1_000), /BRIDGE_AUTH_FAILED/);
    assert.equal(server.isAgentConnected("a", "a-1"), true);
  } finally {
    child.close(); duplicate.close(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("bridge accepts more than 16 authenticated Agents by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-unlimited-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const clients = Array.from({ length: 17 }, (_, index) => {
    const agentId = `agent-${index}`;
    const connectionId = `generation-${index}`;
    return { agentId, client: new BridgeClient(server.path, agentId, server.authorizeAgentConnection(agentId, connectionId), connectionId) };
  });
  try {
    await server.listen();
    for (const { client } of clients) await client.connect();
    assert.ok(clients.every(({ agentId }, index) => server.isAgentConnected(agentId, `generation-${index}`)));
  } finally {
    for (const { client } of clients) client.close();
    await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("bridge enforces an explicitly configured socket limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-limited-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock"), maxConnections: 1 });
  const first = new BridgeClient(server.path, "first", server.authorizeAgentConnection("first", "first-1"), "first-1");
  const second = new BridgeClient(server.path, "second", server.authorizeAgentConnection("second", "second-1"), "second-1");
  try {
    await server.listen();
    await first.connect();
    await assert.rejects(second.connect(1_000), /BRIDGE_CONNECTION_LIMIT: bridge connection limit reached/);
    assert.equal(server.isAgentConnected("first", "first-1"), true);
  } finally {
    first.close(); second.close(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("invalid bridge limits are rejected instead of silently disabling the cap", () => {
  for (const invalid of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new BridgeServer({ path: "unused", maxConnections: invalid }), /BRIDGE_MAX_CONNECTIONS_INVALID/);
    assert.throws(() => new BridgeServer({ path: "unused", helloTimeoutMs: invalid }), /BRIDGE_HELLO_TIMEOUT_INVALID/);
  }
});

test("an unauthenticated socket is destroyed after the hello timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-hello-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock"), helloTimeoutMs: 50 });
  const idle = new Socket();
  try {
    await server.listen();
    idle.on("error", () => {});
    const closed = new Promise<void>((resolve) => idle.once("close", resolve));
    idle.connect(server.path);
    await closed;
    // A lingering half-open socket would make this hang.
    await server.close();
  } finally {
    idle.destroy(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});

test("cancelAgentConnection releases only the matching launch reservation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-bridge-cancel-"));
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const releasedSecret = server.authorizeAgentConnection("released", "released-1");
  server.cancelAgentConnection("released", "released-1");
  const keptSecret = server.authorizeAgentConnection("kept", "kept-1");
  server.cancelAgentConnection("kept", "stale-generation");
  const rejected = new BridgeClient(server.path, "released", releasedSecret, "released-1");
  const accepted = new BridgeClient(server.path, "kept", keptSecret, "kept-1");
  try {
    await server.listen();
    await assert.rejects(rejected.connect(1_000), /BRIDGE_AUTH_FAILED/);
    await accepted.connect();
    assert.equal(server.isAgentConnected("kept", "kept-1"), true);
  } finally {
    rejected.close(); accepted.close(); await server.close(); await rm(dir, { recursive: true, force: true });
  }
});
