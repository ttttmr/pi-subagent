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
