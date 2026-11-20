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
