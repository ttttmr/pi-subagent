import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RpcClient, type RpcEvent } from "../src/rpc/client.ts";

const FIXTURE = join(process.cwd(), "test/fixtures/fake-rpc-child.mjs");

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "pi-subagent-fifo-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function spawnFake(dir: string, name = "child"): RpcClient {
  return RpcClient.spawn({ command: process.execPath, args: [FIXTURE], cwd: dir, timeoutMs: 5_000, fifo: { dir, name, stderrPath: join(dir, `${name}.stderr.log`) } });
}

function collect(client: RpcClient): RpcEvent[] {
  const events: RpcEvent[] = [];
  client.onEvent((event) => events.push(event));
  return events;
}

function waitFor(events: RpcEvent[], predicate: (event: RpcEvent) => boolean, timeoutMs = 5_000): Promise<RpcEvent> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = events.find(predicate);
      if (found) { clearInterval(timer); resolve(found); }
      else if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error("event not observed")); }
    }, 10);
  });
}

function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("FIFO child answers requests, cancels dialogs and writes stderr to a file", async () => withDir(async (dir) => {
  const client = spawnFake(dir);
  try {
    const big = "x".repeat(3_000_000);
    const echo = await client.request({ type: "echo", text: big });
    assert.equal(echo.success, true);
    assert.equal((echo.data as { length: number }).length, big.length, "a frame larger than the FIFO buffer arrives intact");
    assert.equal((echo.data as { pid: number }).pid, client.pid);
    const dialog = await client.request({ type: "dialog", dialogId: "d1" });
    assert.deepEqual(dialog.data, { cancelled: true });
    assert.equal(existsSync(join(dir, "child.rpc-in")), true);
    assert.equal(existsSync(join(dir, "child.rpc-out")), true);
  } finally { await client.close(2_000); }
}));

test("FIFO exit delivers output flushed before exit, then rpc_exit, and removes the FIFOs", async () => withDir(async (dir) => {
  const client = spawnFake(dir);
  const events = collect(client);
  client.request({ type: "exit", code: 7 }).catch(() => {});
  const exit = await waitFor(events, (event) => event.type === "rpc_exit");
  assert.equal(exit.code, 7);
  const order = events.map((event) => event.type);
  assert.ok(order.indexOf("last_words") >= 0 && order.indexOf("last_words") < order.indexOf("rpc_exit"), order.join(","));
  assert.equal(client.exited, true);
  assert.equal(existsSync(join(dir, "child.rpc-in")), false);
  assert.equal(existsSync(join(dir, "child.rpc-out")), false);
  assert.equal(readFileSync(join(dir, "child.stderr.log"), "utf8"), "", "stdin never reached EOF");
}));

test("detach keeps the child running; attach splices a split frame and resumes stdout without loss", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  const pid = first.pid!;
  let current: RpcClient = first;
  try {
    // Phase 1: a frame split across generations.
    await first.request({ type: "partial", head: "hello-" }, 200).catch(() => {});
    await sleep(30);
    const record = await first.detach();
    assert.deepEqual(JSON.parse(JSON.stringify(record)), record, "the handoff record is plain data");
    assert.equal(record.pid, pid);
    assert.equal(Buffer.from(record.stdoutRemainder, "base64").toString("utf8"), '{"type":"split","text":"hello-');
    await assert.rejects(first.request({ type: "echo" }), /not connected/);
    const second = RpcClient.attach(record, { timeoutMs: 5_000 });
    current = second;
    const secondEvents = collect(second);
    assert.equal((await second.request({ type: "rest", tail: "world" })).success, true);
    assert.equal((await waitFor(secondEvents, (event) => event.type === "split")).text, "hello-world");

    // Phase 2: events produced while no generation reads the FIFO.
    await second.request({ type: "ticks", count: 30, everyMs: 10 });
    await waitFor(secondEvents, (event) => event.type === "tick" && event.n === 3);
    const record2 = await second.detach();
    const seenBySecond = secondEvents.filter((event) => event.type === "tick").map((event) => event.n as number);
    await sleep(400); // no reader and no writer for the child's FIFOs
    assert.equal(alive(pid), true);
    const third = RpcClient.attach(record2, { timeoutMs: 5_000 });
    current = third;
    const thirdEvents = collect(third);
    await waitFor(thirdEvents, (event) => event.type === "tick" && event.n === 29);
    const seenByThird = thirdEvents.filter((event) => event.type === "tick").map((event) => event.n as number);
    assert.deepEqual([...seenBySecond, ...seenByThird], [...Array(30).keys()], "every tick arrives exactly once across generations");
    assert.equal([...secondEvents, ...thirdEvents].some((event) => event.type === "rpc_parse_error"), false);
    assert.equal(((await third.request({ type: "echo" })).data as { pid: number }).pid, pid);
  } finally {
    if (current.exited || alive(pid)) await current.close(2_000).catch(() => { if (alive(pid)) process.kill(pid, "SIGKILL"); });
  }
}));

test("attach refuses a process that is gone", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  const record = await first.detach();
  process.kill(record.pid, "SIGKILL");
  for (let attempt = 0; attempt < 100 && alive(record.pid); attempt++) await sleep(10);
  assert.throws(() => RpcClient.attach(record), /RPC_ATTACH_PROCESS_GONE/);
}));

test("an attached client detects exit by polling and removes the FIFOs", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  const record = await first.detach();
  const second = RpcClient.attach(record, { exitPollMs: 20 });
  const events = collect(second);
  second.request({ type: "exit", code: 0 }).catch(() => {});
  const exit = await waitFor(events, (event) => event.type === "rpc_exit");
  assert.equal(exit.code, null, "a generation that did not spawn the process cannot read its exit code");
  assert.ok(events.some((event) => event.type === "last_words"));
  assert.equal(existsSync(record.fifoIn), false);
  assert.equal(existsSync(record.fifoOut), false);
}));

test("close falls back to SIGTERM for a spawned child and an attached child", async () => withDir(async (dir) => {
  const spawned = spawnFake(dir, "spawned");
  const result = await spawned.close(400);
  assert.equal(result.signal, "SIGTERM");

  const first = spawnFake(dir, "attached");
  const record = await first.detach();
  const attached = RpcClient.attach(record, { exitPollMs: 20 });
  const closed = await attached.close(1_000);
  assert.deepEqual(closed, { code: null, signal: null }, "exit observed by polling carries no status");
  assert.equal(alive(record.pid), false);
}));

test("close reports an unconfirmed exit when the child ignores SIGTERM", async () => withDir(async (dir) => {
  const client = spawnFake(dir);
  await client.request({ type: "ignore_sigterm" });
  const result = await client.close(300);
  assert.deepEqual(result, { code: null, signal: null });
  assert.equal(client.exited, false);
  process.kill(client.pid!, "SIGKILL");
}));

test("a failed FIFO spawn reports the process error, publishes exit and removes the FIFOs", async () => withDir(async (dir) => {
  const client = RpcClient.spawn({ command: join(dir, "missing-command"), args: [], cwd: dir, fifo: { dir, name: "missing", stderrPath: join(dir, "missing.stderr.log") } });
  const events = collect(client);
  await waitFor(events, (event) => event.type === "rpc_exit");
  assert.ok(events.some((event) => event.type === "rpc_process_error"));
  assert.equal(existsSync(join(dir, "missing.rpc-in")), false);
  await assert.rejects(client.request({ type: "echo" }), /not connected/);
}));

test("pipe-backed clients cannot be handed off", async () => withDir(async (dir) => {
  const client = RpcClient.spawn({ command: process.execPath, args: [FIXTURE], cwd: dir });
  try { await assert.rejects(client.detach(), /RPC_DETACH_UNSUPPORTED/); }
  finally { await client.close(2_000); }
}));

test("a response to the previous generation's request never resolves a request of the next one", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  const pid = first.pid!;
  let second: RpcClient | undefined;
  try {
    const old = first.request({ type: "delayed", ms: 200 });
    await sleep(20);
    const record = await first.detach();
    await assert.rejects(old, /detached/);
    second = RpcClient.attach(record, { timeoutMs: 5_000 });
    const events = collect(second);
    // Same counter position as the old request; only the per-generation namespace tells them apart.
    const fresh = await second.request({ type: "delayed", ms: 400 });
    assert.deepEqual(fresh.data, { delayed: true });
    assert.equal(fresh.command, "delayed");
    const stray = events.filter((event) => event.type === "response");
    assert.equal(stray.length, 1, "the old response surfaces as an unclaimed event");
    assert.notEqual(stray[0]!.id, (fresh as { id?: string }).id);
  } finally { if (second) await second.close(2_000); else if (alive(pid)) process.kill(pid, "SIGKILL"); }
}));

test("detach refuses while a command is only partly written, and the client stays in charge", async () => withDir(async (dir) => {
  const client = spawnFake(dir);
  try {
    await client.request({ type: "stall_stdin", ms: 600 });
    const big = client.request({ type: "echo", text: "y".repeat(2_000_000) });
    await sleep(20);
    await assert.rejects(client.detach(100), /RPC_DETACH_FLUSH_FAILED/);
    assert.equal(((await big).data as { length: number }).length, 2_000_000, "the command arrived whole once the child read again");
    const record = await client.detach();
    const next = RpcClient.attach(record, { timeoutMs: 5_000 });
    assert.equal((await next.request({ type: "echo", text: "after" })).success, true, "the next generation's first frame is intact");
    await next.close(2_000);
  } finally { if (!client.exited && client.detachable) await client.close(2_000); }
}));

test("events decoded while detach flushes stay with the old generation; the rest reach the new one, each once", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  const pid = first.pid!;
  const before = collect(first);
  let second: RpcClient | undefined;
  try {
    await first.request({ type: "stall_stdin", ms: 300, ticks: 40, everyMs: 10 });
    void first.request({ type: "echo", text: "z".repeat(2_000_000) }).catch(() => {});
    const record = await first.detach(5_000);
    second = RpcClient.attach(record, { timeoutMs: 5_000 });
    const after = collect(second);
    await waitFor(after, (event) => event.type === "tick" && event.n === 39);
    const ticks = [...before, ...after].filter((event) => event.type === "tick").map((event) => event.n as number);
    assert.deepEqual(ticks, [...Array(40).keys()]);
  } finally { if (second) await second.close(2_000); else if (alive(pid)) process.kill(pid, "SIGKILL"); }
}));

test("a detached client is garbage-collectable while its process keeps running", async () => {
  const { execFileSync } = await import("node:child_process");
  const output = execFileSync(process.execPath, ["--expose-gc", "--experimental-transform-types", "--no-warnings", join(process.cwd(), "test/fixtures/detach-gc-probe.ts")], { encoding: "utf8", timeout: 30_000 });
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)!), { collected: true, childAlive: true }, "nothing in the process keeps the old generation's client alive");
});

test("a write below the high-water mark that completes late still lets detach succeed", async () => withDir(async (dir) => {
  const { constants, openSync, writeSync, closeSync } = await import("node:fs");
  const client = spawnFake(dir);
  try {
    await client.request({ type: "stall_stdin", ms: 300 });
    // Fill the child's stdin pipe from outside while it does not read, so the next small command stays
    // queued in this client without ever crossing the high-water mark: no drain event will follow it.
    const filler = openSync(join(dir, "child.rpc-in"), constants.O_WRONLY | constants.O_NONBLOCK);
    try { for (let n = 0; ; n++) writeSync(filler, `${JSON.stringify({ type: "echo", id: `fill-${n}` })}\n`); }
    catch (error) { assert.equal((error as NodeJS.ErrnoException).code, "EAGAIN"); }
    finally { closeSync(filler); }
    const small = client.request({ type: "echo", text: "s".repeat(1024) });
    await sleep(10);
    const record = await client.detach(3_000);
    // Answered before reading stopped, or rejected by the detach: both are correct; it is never lost silently.
    const outcome = await small.then(() => "answered", (error: Error) => error.message);
    assert.ok(outcome === "answered" || /detached/.test(outcome), outcome);
    const next = RpcClient.attach(record, { timeoutMs: 5_000 });
    assert.equal((await next.request({ type: "echo", text: "after" })).success, true, "the queued command arrived whole");
    await next.close(2_000);
  } finally { if (client.detachable) await client.close(2_000); }
}));

test("a dialog request among the replayed bytes is auto-cancelled by the attaching generation", async () => withDir(async (dir) => {
  const first = spawnFake(dir);
  let second: RpcClient | undefined;
  try {
    // The child awaits an answer for d9; the request line itself sits in the bytes handed over undecoded.
    await first.request({ type: "dialog_registered", dialogId: "d9", id: "origin-d9" }, 300).catch(() => {});
    const record = await first.detach();
    record.stdoutRemainder = Buffer.from(`${JSON.stringify({ type: "extension_ui_request", id: "d9", method: "select", title: "pick", options: ["a"] })}\n`).toString("base64");
    second = RpcClient.attach(record, { timeoutMs: 5_000 });
    const events = collect(second);
    const answered = await waitFor(events, (event) => event.type === "response" && event.id === "origin-d9");
    assert.deepEqual(answered.data, { cancelled: true });
  } finally { await second?.close(2_000); }
}));
