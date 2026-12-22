import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { RpcClient } from "../src/rpc/client.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

const PI = process.env.PI_SUBAGENT_PI_COMMAND ?? "pi";
const MODEL = "openai-codex/gpt-5.6-luna";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function eventually<T>(read: () => T | undefined, timeoutMs = 15_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error("condition not reached");
    await sleep(50);
  }
}
/** Marker lines are `pid reason timestamp`; comparisons use `pid reason`. */
const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => line.split(" ").slice(0, 2).join(" ")) : [];
const markerTime = (file: string, entry: string) => Number(readFileSync(file, "utf8").trim().split("\n").find((line) => line.startsWith(`${entry} `))?.split(" ")[2]);
/** FIFOs under one test's private TMPDIR: nothing another session does can show up here. */
const fifosIn = (tmp: string) => { const dir = join(tmp, "pi-subagent"); return existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith(".rpc-in") || name.endsWith(".rpc-out")).sort() : []; };

type AgentView = { state: string; activity?: string; thinkingLevel?: string; lastObservation?: { pid?: number }; lastRuntimeFault?: unknown };

/** A real root Pi in RPC mode, driven by test-only commands; children get a marker extension via a pi wrapper. */
async function startRoot(extraEnv: Record<string, string> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-subagent-reload-e2e-"));
  // A private TMPDIR for the root and its children (short: socket paths are limited to 104 bytes on macOS).
  const tmp = realpathSync(mkdtempSync("/tmp/pse-"));
  const marker = join(cwd, "child-starts.log");
  const wrapper = join(cwd, "pi-child.sh");
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(PI)} "$@" --extension ${JSON.stringify(new URL("./fixtures/reload-child-marker.ts", import.meta.url).pathname)}\n`);
  chmodSync(wrapper, 0o755);
  const sessionFile = join(cwd, "root.jsonl");
  // An existing root session file satisfies the native persistence gate without a model turn.
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: randomUUID(), timestamp: new Date().toISOString(), cwd })}\n`);
  const root = RpcClient.spawn({
    command: PI, cwd, timeoutMs: 60_000,
    args: ["--mode", "rpc", "--model", MODEL, "--thinking", "high", "--session", sessionFile, "--no-extensions", "--extension", new URL("./fixtures/reload-root-extension.ts", import.meta.url).pathname],
    env: { ...process.env, TMPDIR: tmp, PI_SUBAGENT_PI_COMMAND: wrapper, PI_SUBAGENT_PEERS: "0", RELOAD_TEST_MARKER_FILE: marker, ...extraEnv },
  });
  const tool = async (name: string, params: unknown = {}) => {
    const response = await root.request({ type: "prompt", message: `/fx_tool ${name} ${JSON.stringify(params)}` });
    assert.equal(response.success, true, JSON.stringify(response));
    const result = JSON.parse(readFileSync(join(cwd, "fx-result.json"), "utf8")) as { ok: boolean; data?: any; error?: string };
    assert.equal(result.ok, true, result.error ?? "tool failed");
    return result.data;
  };
  const status = async (agentId: string) => (await tool("agent_status", { agentId })).agent as AgentView;
  const reload = async () => {
    const response = await root.request({ type: "prompt", message: "/reload-runtime" });
    assert.equal(response.success, true, JSON.stringify(response));
  };
  assert.equal((await root.request({ type: "get_state" })).success, true);
  /** Children with their start identity, so cleanup can never signal a reused PID. */
  const children: Array<{ pid: number; identity: string }> = [];
  const track = (pid: number) => { children.push({ pid, identity: getProcessIdentity(pid)! }); return pid; };
  const stop = async () => {
    const exit = await root.close(10_000);
    try {
      assert.equal(exit.code, 0, `root exit ${JSON.stringify(exit)}`);
      for (const child of children) {
        const gone = await eventually(() => getProcessIdentity(child.pid) === child.identity ? undefined : true, 10_000).catch(() => false);
        if (!gone) { if (getProcessIdentity(child.pid) === child.identity) process.kill(child.pid, "SIGKILL"); assert.fail(`child ${child.pid} outlived the root quit`); }
      }
      assert.deepEqual(fifosIn(tmp), [], "no FIFO survives a quit");
    } finally { await rm(cwd, { recursive: true, force: true }); await rm(tmp, { recursive: true, force: true }); }
  };
  return { cwd, tmp, marker, root, tool, status, reload, track, stop };
}

test("root reload keeps child processes, reattaches them and propagates the reload", { timeout: 120_000 }, async () => {
  const { cwd, tmp, marker, root, tool, status, reload, track, stop } = await startRoot();
  try {
    const a = (await tool("agent_create", { name: "Reload A" })).agent.agentId as string;
    const b = (await tool("agent_create", { name: "Reload B" })).agent.agentId as string;
    const pidA = track((await status(a)).lastObservation!.pid!), pidB = track((await status(b)).lastObservation!.pid!);
    assert.deepEqual(lines(marker).sort(), [`${pidA} startup`, `${pidB} startup`].sort());
    const fifosBefore = fifosIn(tmp);
    assert.equal(fifosBefore.length, 4);

    await reload();
    assert.deepEqual(lines(join(cwd, "root-starts.log")), [`${root.pid} startup`, `${root.pid} reload`]); // timestamps stripped
    // Each child reloads through the reconnected bridge, in its own unchanged process.
    await eventually(() => lines(marker).filter((line) => line.endsWith(" reload")).length === 2 ? true : undefined);
    assert.deepEqual(lines(marker).filter((line) => line.endsWith(" reload")).sort(), [`${pidA} reload`, `${pidB} reload`].sort());
    for (const [id, pid] of [[a, pidA], [b, pidB]] as const) {
      const current = await status(id);
      assert.equal(current.state, "open");
      assert.equal(current.lastObservation?.pid, pid, "the same process continues");
      assert.equal(current.lastRuntimeFault, undefined, JSON.stringify(current.lastRuntimeFault));
    }
    assert.deepEqual(fifosIn(tmp), fifosBefore, "the same FIFOs are kept");
    // The new generation controls the child over the reattached FIFO and the reconnected bridge.
    await tool("agent_config", { agentId: a, thinking: "low" });
    assert.equal((await status(a)).thinkingLevel, "low");

    await tool("agent_close", { agentId: a });
    assert.equal((await status(a)).state, "closed");
    await eventually(() => alive(pidA) ? undefined : true);

    // A second reload works with children that already run the new code.
    await reload();
    await eventually(() => lines(marker).filter((line) => line === `${pidB} reload`).length === 2 ? true : undefined);
    assert.equal((await status(b)).state, "open");
    assert.equal((await status(b)).lastObservation?.pid, pidB);
  } finally { await stop(); }
});

/** OpenAI-compatible chat endpoint that streams one short reply slowly, so a child is mid-turn for a while. */
function slowModel(chunkDelayMs: number, chunks: string[]) {
  const state = { started: 0, finishedAt: 0 };
  const server: Server = createServer((request, response) => {
    request.resume();
    request.on("end", async () => {
      state.started++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (value: unknown) => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const base = { id: "c1", object: "chat.completion.chunk", created: 0, model: "slow" };
      for (const [index, text] of chunks.entries()) {
        send({ ...base, choices: [{ index: 0, delta: index === 0 ? { role: "assistant", content: text } : { content: text }, finish_reason: null }] });
        await sleep(chunkDelayMs);
      }
      send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      response.end("data: [DONE]\n\n");
      state.finishedAt = Date.now();
    });
  });
  return { server, state, listen: () => new Promise<string>((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))) };
}

test("a child mid-turn keeps its turn across the root reload and reloads after it settles", { timeout: 120_000 }, async () => {
  const model = slowModel(300, ["The ", "turn ", "survives ", "the ", "reload."]);
  const url = await model.listen();
  const { marker, tool, status, reload, track, stop } = await startRoot({ RELOAD_TEST_LLM_URL: url });
  try {
    const c = (await tool("agent_create", { name: "Busy C", model: "reloadtest/slow" })).agent.agentId as string;
    const pid = track((await status(c)).lastObservation!.pid!);
    await tool("agent_send", { agentId: c, text: "Say something." });
    await eventually(() => model.state.started === 1 ? true : undefined);
    assert.notEqual((await status(c)).activity, "idle");

    await reload();
    assert.equal(model.state.finishedAt, 0, "the root reloaded while the child was still streaming");
    await eventually(() => lines(marker).includes(`${pid} reload`) ? true : undefined);
    assert.ok(model.state.finishedAt > 0);
    assert.ok(markerTime(marker, `${pid} reload`) >= model.state.finishedAt, "the child reloads only after its turn ended");
    assert.equal(model.state.started, 1, "the turn was not restarted");
    const after = await status(c);
    assert.equal(after.state, "open");
    assert.equal(after.activity, "idle", "events produced during the handoff were replayed");
    assert.equal(after.lastObservation?.pid, pid);
    assert.equal(after.lastRuntimeFault, undefined, JSON.stringify(after.lastRuntimeFault));
    const history = await tool("agent_read", { agentId: c, types: ["assistant"], limit: 5 });
    assert.match(JSON.stringify(history), /The turn survives the reload\./);
  } finally { await stop(); model.server.close(); }
});

test("back-to-back root reloads hand each child over once per generation and keep it controllable", { timeout: 120_000 }, async () => {
  const { cwd, tmp, marker, root, tool, status, reload, track, stop } = await startRoot();
  try {
    const ids = [(await tool("agent_create", { name: "Twice A" })).agent.agentId as string, (await tool("agent_create", { name: "Twice B" })).agent.agentId as string];
    // One at a time: fixture tool calls share a single result file.
    const pids: number[] = [];
    for (const id of ids) pids.push(track((await status(id)).lastObservation!.pid!));
    const fifosBefore = fifosIn(tmp);
    // The second reload starts while the children are still answering the first one's reload request.
    await reload();
    await reload();
    await reload();
    // Epoch check: a child may fold several requests into one reload, but it must reload after the last
    // root generation took over; that generation is the one it ends up connected to.
    const rootReloads = readFileSync(join(cwd, "root-starts.log"), "utf8").trim().split("\n").filter((line) => line.split(" ")[1] === "reload");
    assert.equal(rootReloads.length, 3);
    const lastRootReload = Number(rootReloads.at(-1)!.split(" ")[2]);
    const lastChildReload = (pid: number) => Math.max(0, ...readFileSync(marker, "utf8").trim().split("\n").filter((line) => line.startsWith(`${pid} reload `)).map((line) => Number(line.split(" ")[2])));
    await eventually(() => pids.every((pid) => lastChildReload(pid) > lastRootReload) ? true : undefined);
    for (const [index, id] of ids.entries()) {
      const current = await status(id);
      assert.equal(current.state, "open", id);
      assert.equal(current.lastObservation?.pid, pids[index], "the same process continues");
      assert.equal(current.lastRuntimeFault, undefined, JSON.stringify(current.lastRuntimeFault));
      assert.equal(lines(marker).filter((line) => line === `${pids[index]} startup`).length, 1, "never restarted");
    }
    assert.deepEqual(fifosIn(tmp), fifosBefore);
    await tool("agent_config", { agentId: ids[0], thinking: "low" });
    assert.equal((await status(ids[0]!)).thinkingLevel, "low");
    assert.equal(root.exited, false);
  } finally { await stop(); }
});
