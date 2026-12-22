import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../src/extension.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { childMarkerEntry } from "../src/native/child-session.ts";
import { STATE_CUSTOM_TYPE } from "../src/native/state-store.ts";
import { depositReloadHandoff } from "../src/native/reload-handoff.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One real root extension generation over a scripted Pi API; generations of one session share the port. */
function generation(dir: string, sessionId: string, port: FakeNativeStatePort, header: Record<string, unknown> | null = null, ui: Record<string, unknown> = {}, model: () => unknown = () => ({ provider: "p", id: "m" })) {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, { execute: (id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<{ details?: unknown }> }>();
  const sent: Array<{ customType: string; content: string; details?: Record<string, unknown> }> = [];
  const pi = {
    on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool(tool: never) { tools.set((tool as { name: string }).name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {}, registerFlag() {},
    getSessionName: () => "Root", setSessionName() {},
    appendEntry: (customType: string, data: unknown) => { if (customType === STATE_CUSTOM_TYPE) { const envelope = data as { recordType: never; data: unknown; sequence: number }; port.append(envelope.recordType, envelope.data, envelope.sequence); } },
    sendMessage(message: (typeof sent)[number]) { sent.push(message); },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir, get model() { return model(); }, thinkingLevel: "high", isIdle: () => true,
    ui: { notify() {}, setWidget() {}, setStatus() {}, custom: async () => undefined, theme: {}, ...ui },
    abort() {}, shutdown() {},
    sessionManager: {
      getSessionId: () => sessionId, getSessionFile: () => join(dir, `${sessionId}.jsonl`), getSessionDir: () => dir, getHeader: () => header,
      getEntries: () => port.readEntries(), getBranch: () => [],
    },
  } as unknown as ExtensionContext;
  rootExtension(pi);
  const fire = async (event: string, payload: unknown) => { for (const handler of handlers.get(event) ?? []) await handler(payload, ctx); };
  return {
    sent, fire,
    start: (reason = "startup") => fire("session_start", { type: "session_start", reason }),
    stop: (reason = "quit") => fire("session_shutdown", { type: "session_shutdown", reason }),
    call: async (tool: string, params: Record<string, unknown>) => (await tools.get(tool)!.execute("t", params, undefined, undefined, ctx)).details as Record<string, unknown>,
  };
}

/** Each test gets its own private TMPDIR, so the shared pi-subagent directory starts out missing. */
function withTmp<T>(run: (dir: string) => Promise<T>): Promise<T> {
  // Short: a Unix socket path must stay under 104 bytes on macOS.
  const root = realpathSync(mkdtempSync("/tmp/psr-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  return run(root).finally(() => { if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous; rmSync(root, { recursive: true, force: true }); });
}

test("the first root on a fresh temp directory can use peers", async () => withTmp(async (dir) => {
  const sessionId = `fresh-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  const root = generation(dir, sessionId, new FakeNativeStatePort({ rootSessionId: sessionId }));
  await root.start();
  try {
    const peers = await root.call("agent_peers", {}) as { peers: unknown[] };
    assert.deepEqual(peers.peers, []);
  } finally { await root.stop(); }
}));

test("a message in the root's coalescing window survives the root's reload, stays accepted and is read once", async () => withTmp(async (dir) => {
  const sessionA = `inbox-a-${Math.random().toString(36).slice(2, 10)}`, sessionB = `inbox-b-${Math.random().toString(36).slice(2, 10)}`;
  for (const id of [sessionA, sessionB]) writeFileSync(join(dir, `${id}.jsonl`), "");
  const portA = new FakeNativeStatePort({ rootSessionId: sessionA });
  const oldA = generation(dir, sessionA, portA);
  const b = generation(dir, sessionB, new FakeNativeStatePort({ rootSessionId: sessionB }));
  await oldA.start(); await b.start();
  let newA: ReturnType<typeof generation> | undefined;
  try {
    const sending = b.call("agent_send", { agentId: sessionA, text: "hello across the reload" });
    const inbound = () => portA.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { status?: string; text?: string; messageId?: string } }; return env?.recordType === "message" && env.data?.text === "hello across the reload" ? [env.data] : []; }).at(-1);
    for (let attempt = 0; attempt < 100 && !inbound(); attempt++) await sleep(5);
    assert.equal(inbound()?.status, "accepted");
    assert.equal(oldA.sent.length, 0, "still inside the 200 ms window");
    await oldA.stop("reload");
    newA = generation(dir, sessionA, portA);
    await newA.start("reload");
    for (let attempt = 0; attempt < 100 && !newA.sent.length; attempt++) await sleep(10);
    assert.equal(oldA.sent.length, 0);
    assert.equal(newA.sent.length, 1);
    assert.match(newA.sent[0]!.content, /hello across the reload/);
    assert.equal(inbound()?.status, "accepted", "not downgraded to unknown by the restore");
    await newA.fire("message_end", { type: "message_end", message: { role: "custom", ...newA.sent[0] } });
    for (let attempt = 0; attempt < 100 && inbound()?.status !== "delivered"; attempt++) await sleep(10);
    assert.equal(inbound()?.status, "delivered");
    await sending;
  } finally { await (newA ?? oldA).stop().catch(() => {}); await b.stop().catch(() => {}); }
}));

test("startup paths established not to be a writable root end handed children; an undetermined failure retains them", async () => withTmp(async (dir) => {
  for (const variant of ["child session opened directly", "session start throws"] as const) {
    const sessionId = `abandon-${Math.random().toString(36).slice(2, 10)}`;
    writeFileSync(join(dir, `${sessionId}.jsonl`), variant === "session start throws" ? "{not json\n" : "");
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => sleeper.once("exit", (_code, signal) => resolve(signal)));
    const port = new FakeNativeStatePort({ rootSessionId: sessionId });
    if (variant === "session start throws") port.readEntries = () => { throw new Error("STATE_CORRUPT: injected"); };
    depositReloadHandoff({ rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`), agents: [{ agentId: "x", connectionId: "c", secret: "s", rpc: { pid: sleeper.pid!, processIdentity: getProcessIdentity(sleeper.pid!)!, fifoIn: join(dir, "x.in"), fifoOut: join(dir, "x.out"), stdoutRemainder: "" } }] }, 60_000);
    if (variant === "child session opened directly") port.readEntries = () => [childMarkerEntry(sessionId)];
    const root = generation(dir, sessionId, port, variant === "child session opened directly" ? { parentSession: "/elsewhere.jsonl" } : null);
    await root.start("reload").catch(() => {});
    if (variant === "child session opened directly") {
      // Established not to be a writable root: nothing could record the child, so it is ended.
      assert.equal(await Promise.race([exited, sleep(2_000).then(() => "still running")]), "SIGTERM", variant);
    } else {
      // A failure before writability is known is not proof that the child can be ended blind: it is retained.
      assert.equal(await Promise.race([exited, sleep(300).then(() => "still running")]), "still running", variant);
      const { takeReloadHandoff } = await import("../src/native/reload-handoff.ts");
      assert.equal(takeReloadHandoff(sessionId, "startup")?.retained, true);
      sleeper.kill("SIGKILL");
    }
    await root.stop().catch(() => {});
  }
}));

test("an unsafe FIFO directory ends handed children but still restores the root's own inbox", async () => withTmp(async (dir) => {
  const { mkdirSync } = await import("node:fs");
  const sessionId = `fifo-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  mkdirSync(join(dir, "pi-subagent"), { mode: 0o700 });
  mkdirSync(join(dir, "pi-subagent", `${sessionId}.fifo`), { mode: 0o755 }); // group/other may enter
  const { chmodSync } = await import("node:fs");
  chmodSync(join(dir, "pi-subagent", `${sessionId}.fifo`), 0o755);
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => sleeper.once("exit", (_code, signal) => resolve(signal)));
  depositReloadHandoff({
    rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`),
    agents: [{ agentId: "x", connectionId: "c", secret: "s", rpc: { pid: sleeper.pid!, processIdentity: getProcessIdentity(sleeper.pid!)!, fifoIn: join(dir, "x.in"), fifoOut: join(dir, "x.out"), stdoutRemainder: "" } }],
    rootInbox: { items: [{ message: { customType: "pi-subagent-message", content: "inbox survives", display: true, details: {} }, deliverAs: "followUp" }], paused: false },
  }, 60_000);
  const root = generation(dir, sessionId, new FakeNativeStatePort({ rootSessionId: sessionId }));
  try {
    await root.start("reload");
    assert.equal(await Promise.race([exited, sleep(2_000).then(() => "still running")]), "SIGTERM");
    for (let attempt = 0; attempt < 100 && !root.sent.length; attempt++) await sleep(10);
    assert.match(root.sent[0]?.content ?? "", /inbox survives/);
  } finally { await root.stop().catch(() => {}); if (sleeper.exitCode === null) sleeper.kill("SIGKILL"); }
}));

test("an unsafe shared bridge directory fails closed instead of binding there", async () => withTmp(async (dir) => {
  const { chmodSync, mkdirSync } = await import("node:fs");
  const sessionId = `unsafe-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  mkdirSync(join(dir, "pi-subagent"));
  chmodSync(join(dir, "pi-subagent"), 0o777);
  const root = generation(dir, sessionId, new FakeNativeStatePort({ rootSessionId: sessionId }));
  await assert.rejects(root.start(), /PI_SUBAGENT_BRIDGE_DIRECTORY_UNSAFE/);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(dir, "pi-subagent", `${sessionId}.sock`)), false);
  await root.stop().catch(() => {});
}));

test("without a usable FIFO directory, handed children stay accountable until their exit is confirmed", { timeout: 30_000 }, async () => withTmp(async (dir) => {
  const { chmodSync, mkdirSync } = await import("node:fs");
  const sessionId = `acct-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  mkdirSync(join(dir, "pi-subagent"), { mode: 0o700 });
  mkdirSync(join(dir, "pi-subagent", `${sessionId}.fifo`));
  chmodSync(join(dir, "pi-subagent", `${sessionId}.fifo`), 0o755);
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  const now = new Date().toISOString();
  const record = (agentId: string, parentAgentId: string | null) => ({ agentId, name: agentId, parentAgentId, rootSessionId: sessionId, childSessionFile: join(dir, `${agentId}.jsonl`), cwd: dir, state: "open", activity: "idle", createdAt: now, updatedAt: now });
  port.append("agent", record(sessionId, null), 1);
  port.append("agent", record("polite", sessionId), 2);
  port.append("agent", record("stubborn", sessionId), 3);
  const polite = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const stubborn = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await sleep(150); // let the stubborn child install its handler
  const handed = (agentId: string, pid: number) => ({ agentId, connectionId: `${agentId}-c`, secret: "s", rpc: { pid, processIdentity: getProcessIdentity(pid)!, fifoIn: join(dir, `${agentId}.in`), fifoOut: join(dir, `${agentId}.out`), stdoutRemainder: "" } });
  depositReloadHandoff({ rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`), agents: [handed("polite", polite.pid!), handed("stubborn", stubborn.pid!)] }, 60_000);
  const root = generation(dir, sessionId, port);
  const state = (agentId: string) => port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { agentId?: string; state?: string } }; return env?.recordType === "agent" && env.data?.agentId === agentId ? [env.data.state] : []; }).at(-1);
  try {
    await root.start("reload");
    assert.equal(polite.exitCode !== null || polite.signalCode !== null, true, "ended and confirmed");
    assert.equal(state("polite"), "stopped");
    assert.equal(stubborn.exitCode === null && stubborn.signalCode === null, true, "still running");
    assert.equal(state("stubborn"), "unknown", "never wakeable while the old process may still run");
    // Whatever the generation still owns unconfirmed at shutdown goes to the ledger for the next owner.
    const { pendingExitPath, readPendingExits } = await import("../src/native/pending-exit.ts");
    const ledger = pendingExitPath(join(dir, `${sessionId}.jsonl`));
    rmSync(ledger, { force: true });
    await root.stop();
    assert.deepEqual(readPendingExits(ledger).map((record) => record.pid), [stubborn.pid]);
  } finally { await root.stop().catch(() => {}); for (const child of [polite, stubborn]) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
}));

test("a writable root whose startup fails keeps the handed children for its next start; a live one is never stopped", { skip: process.platform === "linux" ? "identity comes from /proc on Linux" : false, timeout: 30_000 }, async () => withTmp(async (dir) => {
  const sessionId = `retain-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  const now = new Date().toISOString();
  const record = (agentId: string, parentAgentId: string | null) => ({ agentId, name: agentId, parentAgentId, rootSessionId: sessionId, childSessionFile: join(dir, `${agentId}.jsonl`), cwd: dir, state: "open", activity: "idle", createdAt: now, updatedAt: now });
  port.append("agent", record(sessionId, null), 1);
  port.append("agent", record("kid", sessionId), 2);
  const kid = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await sleep(150);
  const identity = getProcessIdentity(kid.pid!)!;
  depositReloadHandoff({ rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`), agents: [{ agentId: "kid", connectionId: "kid-c", secret: "s", rpc: { pid: kid.pid!, processIdentity: identity, fifoIn: join(dir, "kid.in"), fifoOut: join(dir, "kid.out"), stdoutRemainder: "" } }] }, 60_000);
  const state = () => port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { agentId?: string; state?: string } }; return env?.recordType === "agent" && env.data?.agentId === "kid" ? [env.data.state] : []; }).at(-1);
  const first = generation(dir, sessionId, port);
  const path = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent"; // ps unavailable while this root starts
    await assert.rejects(first.start("reload"), /PARENT_IDENTITY_UNAVAILABLE/);
    process.env.PATH = path;
    const second = generation(dir, sessionId, port);
    await second.start("startup");
    assert.equal(kid.exitCode === null && kid.signalCode === null, true, "still running");
    assert.notEqual(state(), "stopped", "never recorded stopped while the process lives");
    assert.equal(state(), "unknown");
    await second.stop().catch(() => {});
  } finally { process.env.PATH = path; if (kid.exitCode === null && kid.signalCode === null) kid.kill("SIGKILL"); }
}));

test("credentials are restored only for handed children the tree knows", async () => withTmp(async (dir) => {
  const { BridgeClient } = await import("../src/bridge/server.ts");
  const sessionId = `cred-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  const stranger = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const bridgePath = join(dir, "pi-subagent", `${sessionId}.sock`);
  depositReloadHandoff({ rootSessionId: sessionId, bridgePath, agents: [{ agentId: "stranger", connectionId: "st-c", secret: "st-secret", rpc: { pid: stranger.pid!, processIdentity: getProcessIdentity(stranger.pid!)!, fifoIn: join(dir, "st.in"), fifoOut: join(dir, "st.out"), stdoutRemainder: "" } }] }, 60_000);
  const root = generation(dir, sessionId, new FakeNativeStatePort({ rootSessionId: sessionId }));
  try {
    await root.start("reload");
    const client = new BridgeClient(bridgePath, "stranger", "st-secret", "st-c");
    await assert.rejects(client.connect(1_000), /BRIDGE_AUTH_FAILED/);
  } finally { await root.stop().catch(() => {}); if (stranger.exitCode === null && stranger.signalCode === null) stranger.kill("SIGKILL"); }
}));

test("a tree shutdown removes only its own FIFOs and leaves a directory it can no longer trust", async () => withTmp(async (dir) => {
  const { chmodSync, existsSync } = await import("node:fs");
  const sessionId = `clean-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  const fifoDir = join(dir, "pi-subagent", `${sessionId}.fifo`);
  const root = generation(dir, sessionId, new FakeNativeStatePort({ rootSessionId: sessionId }));
  await root.start();
  writeFileSync(join(fifoDir, "not-a-fifo.rpc-in"), "keep me");
  chmodSync(fifoDir, 0o755);
  await root.stop();
  assert.equal(existsSync(join(fifoDir, "not-a-fifo.rpc-in")), true);
  assert.equal(existsSync(fifoDir), true);
  // A clean, private, empty directory is removed.
  const other = `clean2-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${other}.jsonl`), "");
  const second = generation(dir, other, new FakeNativeStatePort({ rootSessionId: other }));
  await second.start();
  assert.equal(existsSync(join(dir, "pi-subagent", `${other}.fifo`)), true);
  await second.stop();
  assert.equal(existsSync(join(dir, "pi-subagent", `${other}.fifo`)), false);
}));

/** A real FIFO-backed fake Pi child, detached so a test can hand it to a root as a reload would. */
async function fifoChild(dir: string, sessionId: string, agentId: string) {
  const { RpcClient } = await import("../src/rpc/client.ts");
  const { childSessionName } = await import("../src/tool-contract.ts");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(dir, "pi-subagent"), { recursive: true, mode: 0o700 });
  const fifoDir = join(dir, "pi-subagent", `${sessionId}.fifo`);
  mkdirSync(fifoDir, { recursive: true, mode: 0o700 });
  const childSessionFile = join(dir, `${agentId}.jsonl`);
  const client = RpcClient.spawn({ command: process.execPath, args: [new URL("./fixtures/fake-rpc-child.mjs", import.meta.url).pathname], cwd: dir, timeoutMs: 5_000,
    env: { ...process.env, FAKE_SESSION_FILE: childSessionFile, FAKE_SESSION_NAME: childSessionName(agentId) }, fifo: { dir: fifoDir, name: agentId, stderrPath: join(dir, `${agentId}.stderr.log`) } });
  await client.request({ type: "echo" });
  const rpc = await client.detach();
  return { rpc, childSessionFile, handoff: { agentId, connectionId: `${agentId}-c`, secret: "s", rpc } };
}
function openRecords(port: FakeNativeStatePort, dir: string, sessionId: string, agentIds: string[]) {
  const now = new Date().toISOString();
  const record = (agentId: string, parentAgentId: string | null) => ({ agentId, name: agentId, parentAgentId, rootSessionId: sessionId, childSessionFile: join(dir, `${agentId}.jsonl`), cwd: dir, state: "open", activity: "idle", createdAt: now, updatedAt: now });
  port.append("agent", record(sessionId, null), 1);
  agentIds.forEach((agentId, index) => port.append("agent", record(agentId, sessionId), index + 2));
}
const recordedState = (port: FakeNativeStatePort, agentId: string) => port.readEntries().flatMap((entry) => { const env = entry.data as { recordType?: string; data?: { agentId?: string; state?: string } }; return env?.recordType === "agent" && env.data?.agentId === agentId ? [env.data.state] : []; }).at(-1);
const aliveIdentity = (pid: number, identity: string) => getProcessIdentity(pid) === identity;

test("a reattachable child survives its root's failed startup intact and is reattached, same process", { skip: process.platform === "linux" ? "identity comes from /proc on Linux" : false, timeout: 30_000 }, async () => withTmp(async (dir) => {
  const { existsSync } = await import("node:fs");
  const { RootOwnerLock } = await import("../src/native/root-owner.ts");
  const { readPendingExits, pendingExitPath } = await import("../src/native/pending-exit.ts");
  const sessionId = `reat-${Math.random().toString(36).slice(2, 10)}`;
  const sessionFile = join(dir, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, "");
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  openRecords(port, dir, sessionId, ["kid"]);
  const { rpc, handoff } = await fifoChild(dir, sessionId, "kid");
  depositReloadHandoff({ rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`), agents: [handoff] }, 60_000);
  const path = process.env.PATH;
  try {
    process.env.PATH = "/nonexistent";
    await assert.rejects(generation(dir, sessionId, port).start("reload"), /PARENT_IDENTITY_UNAVAILABLE/);
    process.env.PATH = path;
    assert.equal(existsSync(rpc.fifoIn) && existsSync(rpc.fifoOut), true, "its FIFOs were kept");
    assert.notEqual(recordedState(port, "kid"), "stopped");
    assert.deepEqual(readPendingExits(pendingExitPath(sessionFile)).map((record) => record.pid), [rpc.pid], "recorded for any next owner");
    // Another process cannot take the tree meanwhile: the owner marker still names this live process.
    assert.throws(() => new RootOwnerLock(`${sessionFile}.pi-subagent-owner`, { pid: rpc.pid, rootSessionId: sessionId, connectionId: "other" }).acquire(), /ROOT_OWNER_CONFLICT/);
    const second = generation(dir, sessionId, port);
    await second.start("startup");
    assert.equal(recordedState(port, "kid"), "open");
    assert.equal(aliveIdentity(rpc.pid, rpc.processIdentity), true, "the same process, reattached");
    await second.stop();
  } finally { process.env.PATH = path; if (aliveIdentity(rpc.pid, rpc.processIdentity)) process.kill(rpc.pid, "SIGKILL"); }
}));

test("a startup that fails after building its manager records no stop for children still in hand", { timeout: 30_000 }, async () => withTmp(async (dir) => {
  const sessionId = `ui-${Math.random().toString(36).slice(2, 10)}`;
  writeFileSync(join(dir, `${sessionId}.jsonl`), "");
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  openRecords(port, dir, sessionId, ["kid"]);
  const { rpc, handoff } = await fifoChild(dir, sessionId, "kid");
  depositReloadHandoff({ rootSessionId: sessionId, bridgePath: join(dir, "pi-subagent", `${sessionId}.sock`), agents: [handoff] }, 60_000);
  // Root registration reads the model after the manager exists and before any child is adopted.
  let failOnce = true;
  const model = () => { if (failOnce) { failOnce = false; throw new Error("ROOT_INIT_FAILED"); } return { provider: "p", id: "m" }; };
  try {
    await assert.rejects(generation(dir, sessionId, port, null, {}, model).start("reload"), /ROOT_INIT_FAILED/);
    assert.notEqual(recordedState(port, "kid"), "stopped");
    const second = generation(dir, sessionId, port);
    await second.start("startup");
    assert.equal(recordedState(port, "kid"), "open");
    assert.equal(aliveIdentity(rpc.pid, rpc.processIdentity), true);
    await second.stop();
  } finally { if (aliveIdentity(rpc.pid, rpc.processIdentity)) process.kill(rpc.pid, "SIGKILL"); }
}));

test("the pending-exit ledger keeps an Agent unknown and owned across owners until its process is proven gone", { timeout: 30_000 }, async () => withTmp(async (dir) => {
  const { writePendingExits, readPendingExits, pendingExitPath } = await import("../src/native/pending-exit.ts");
  const sessionId = `ledger-${Math.random().toString(36).slice(2, 10)}`;
  const sessionFile = join(dir, `${sessionId}.jsonl`);
  writeFileSync(sessionFile, "");
  const port = new FakeNativeStatePort({ rootSessionId: sessionId });
  openRecords(port, dir, sessionId, ["kid"]);
  const kid = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await sleep(150);
  const identity = getProcessIdentity(kid.pid!)!;
  // As another process (or an earlier generation) would have left it: no deposit, no secret.
  writePendingExits(pendingExitPath(sessionFile), [{ agentId: "kid", pid: kid.pid!, processIdentity: identity }]);
  try {
    const first = generation(dir, sessionId, port);
    await first.start("startup");
    assert.equal(recordedState(port, "kid"), "unknown", "never wakeable while its process lives");
    await assert.rejects(first.call("agent_resume", { agentId: "kid" }));
    await first.stop();
    assert.equal(readPendingExits(pendingExitPath(sessionFile)).length, 1, "still pending for the next owner");
    kid.kill("SIGKILL");
    await new Promise((resolve) => kid.once("exit", resolve));
    const second = generation(dir, sessionId, port);
    await second.start("startup");
    assert.equal(recordedState(port, "kid"), "stopped", "settled on evidence");
    assert.equal(readPendingExits(pendingExitPath(sessionFile)).length, 0);
    await second.stop();
  } finally { if (kid.exitCode === null && kid.signalCode === null) kid.kill("SIGKILL"); }
}));
