import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { StateCore } from "../src/core/state.ts";
import type { AgentActivity, NativeEntry } from "../src/core/types.ts";
import type { DeadlineScheduler } from "../src/core/watchdog.ts";
import {
  formatT3KeepaliveMessage,
  isRunningUnderT3,
  listKeepaliveAgents,
  resumeKeepaliveTurnState,
  T3_KEEPALIVE_IDLE_MS,
  T3_KEEPALIVE_RETRY_MS,
  T3_KEEPALIVE_TYPE,
  T3KeepaliveController,
  type KeepaliveTurnState,
} from "../src/core/t3-keepalive.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import rootExtension from "../src/extension.ts";
import { registerT3KeepaliveRenderer } from "../src/ui/agent-renderers.ts";

class ManualScheduler implements DeadlineScheduler {
  nowMs = 1_000_000;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void; cancelled: boolean }>();

  now(): number { return this.nowMs; }

  schedule(fn: () => void, delayMs: number): unknown {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.nowMs + Math.max(0, delayMs), fn, cancelled: false });
    return id;
  }

  cancel(handle: unknown): void {
    const task = this.tasks.get(handle as number);
    if (task) task.cancelled = true;
  }

  pending(): number {
    return [...this.tasks.values()].filter((task) => !task.cancelled).length;
  }

  advance(ms: number): void {
    this.nowMs += ms;
    for (;;) {
      const next = [...this.tasks.entries()]
        .filter(([, task]) => !task.cancelled && task.at <= this.nowMs)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, task] = next;
      this.tasks.delete(id);
      task.fn();
    }
  }
}

interface SentMessage {
  message: { customType: string; content: string; display: boolean; details?: unknown };
  options: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" };
}

function fixture(options: {
  mode?: string;
  env?: NodeJS.ProcessEnv;
  sessionId?: string;
  idleMs?: number;
  retryMs?: number;
  turnStore?: Map<string, KeepaliveTurnState>;
  sendHook?: (sent: SentMessage) => void;
} = {}) {
  const scheduler = new ManualScheduler();
  const state = new StateCore(new FakeNativeStatePort({ rootSessionId: options.sessionId ?? "keepalive-session" }));
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/project", childSessionFile: "root.jsonl" });
  const child = (agentId: string, parentAgentId = "root", name = agentId) =>
    state.createAgent({ agentId, name, parentAgentId, cwd: "/project", childSessionFile: `${agentId}.jsonl` });

  const sent: SentMessage[] = [];
  const pi = {
    sendMessage(message: SentMessage["message"], sendOptions: SentMessage["options"] = {}) {
      const entry = { message, options: sendOptions };
      sent.push(entry);
      options.sendHook?.(entry);
    },
  } as unknown as Pick<ExtensionAPI, "sendMessage">;

  let idle = true;
  const sessionId = options.sessionId ?? "keepalive-session";
  const ctx = {
    mode: options.mode ?? "rpc",
    isIdle: () => idle,
    sessionManager: { getSessionId: () => sessionId },
  } as unknown as ExtensionContext;

  const turnStore = options.turnStore ?? new Map<string, KeepaliveTurnState>();
  const controller = new T3KeepaliveController(pi, {
    scheduler,
    env: options.env ?? { T3CODE_THREAD_ID: "thread-123" },
    idleMs: options.idleMs,
    retryMs: options.retryMs,
    turnStore,
    wallClock: () => 1_796_256_000_000 + scheduler.nowMs,
  });

  return {
    scheduler,
    state,
    child,
    sent,
    ctx,
    turnStore,
    controller,
    setIdle: (value: boolean) => { idle = value; },
  };
}

test("isRunningUnderT3 enables only RPC sessions with non-empty T3CODE_THREAD_ID", () => {
  assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: "abc" }, "rpc"), true);
  assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: "abc" }, "tui"), false);
  assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: "abc" }, undefined), false);
  assert.equal(isRunningUnderT3({ T3CODE_THREAD_ID: "" }, "rpc"), false);
  assert.equal(isRunningUnderT3({}, "rpc"), false);
});

test("listKeepaliveAgents includes every active lifecycle/activity state and excludes lone idle", () => {
  const { state, child } = fixture();
  assert.deepEqual(listKeepaliveAgents(state, "root"), []);

  for (const activity of ["generating", "tool", "compacting", "retrying"] satisfies AgentActivity[]) {
    child(`busy-${activity}`);
    state.markStarted(`busy-${activity}`, { observedAt: "now" });
    state.markActivity(`busy-${activity}`, activity);
  }
  child("starting");
  child("closing");
  state.beginClose("closing");
  child("plain-idle");
  state.markStarted("plain-idle", { observedAt: "now" });
  child("stopped");
  state.markStopped("stopped", "normal");
  child("closed");
  state.markClosed("closed");
  child("unknown");
  state.markCloseUnconfirmed("unknown");

  const ids = listKeepaliveAgents(state, "root").map((item) => item.agentId).sort();
  assert.deepEqual(ids, [
    "busy-compacting",
    "busy-generating",
    "busy-retrying",
    "busy-tool",
    "closing",
    "starting",
  ]);
});

test("listKeepaliveAgents includes open+idle descendants with unanswered incoming expectsReply, and excludes settled/upward/stopped/peer requests", () => {
  const { state, child } = fixture();

  // Open + idle with an unanswered downward expectsReply (e.g. waiting on background tmux task, replyWithinMs = 40min)
  child("waiting-tmux");
  state.markStarted("waiting-tmux", { observedAt: "now" });
  const req = state.acceptMessage({
    fromAgentId: "root",
    toAgentId: "waiting-tmux",
    text: "long task",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });

  // Open + idle whose expectsReply was already answered
  child("replied-idle");
  state.markStarted("replied-idle", { observedAt: "now" });
  const doneReq = state.acceptMessage({
    fromAgentId: "root",
    toAgentId: "replied-idle",
    text: "done task",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });
  state.markMessageDone(doneReq.messageId, "now");

  // Open + idle that asked root a question (root owes child a reply, e.g. waiting on user approval)
  child("awaiting-root");
  state.markStarted("awaiting-root", { observedAt: "now" });
  state.acceptMessage({
    fromAgentId: "awaiting-root",
    toAgentId: "root",
    text: "approve?",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });

  // Stopped/closed descendants with unanswered expectsReply must NOT trigger keepalive
  child("stopped-with-req");
  state.markStarted("stopped-with-req", { observedAt: "now" });
  state.acceptMessage({
    fromAgentId: "root",
    toAgentId: "stopped-with-req",
    text: "stopped task",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });
  state.markStopped("stopped-with-req", "parent_exit");

  // External peer request must NOT trigger subagent keepalive
  state.acceptPeerOutbound({
    fromAgentId: "root",
    peer: { agentId: "peer-1", rootSessionId: "peer-session" },
    text: "peer work",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });

  // Closed ancestor's old pending request to an open+idle grandchild must NOT keep alive
  child("closed-parent");
  state.markStarted("closed-parent", { observedAt: "now" });
  child("orphan-grandchild", "closed-parent");
  state.markStarted("orphan-grandchild", { observedAt: "now" });
  state.acceptMessage({
    fromAgentId: "closed-parent",
    toAgentId: "orphan-grandchild",
    text: "stale",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });
  state.markClosed("closed-parent");

  const listed = listKeepaliveAgents(state, "root");
  assert.deepEqual(
    listed.map((item) => ({ agentId: item.agentId, status: item.status, pendingReplyCount: item.pendingReplyCount })),
    [{ agentId: "waiting-tmux", status: "idle", pendingReplyCount: 1 }],
  );

  // Completing or cancelling the request drops the open+idle child from keepalive eligibility
  state.markMessageDone(req.messageId, "now");
  assert.deepEqual(listKeepaliveAgents(state, "root"), []);
});

test("listKeepaliveAgents tracks active or reply-owing grandchildren even when their parent is idle without pending replies", () => {
  const { state, child } = fixture();
  child("parent-idle");
  state.markStarted("parent-idle", { observedAt: "now" });
  child("grand-active", "parent-idle");
  state.markStarted("grand-active", { observedAt: "now" });
  state.markActivity("grand-active", "tool");
  child("grand-waiting", "parent-idle");
  state.markStarted("grand-waiting", { observedAt: "now" });
  state.acceptMessage({
    fromAgentId: "parent-idle",
    toAgentId: "grand-waiting",
    text: "subtask",
    expectsReply: true,
    replyWithinMs: 2_400_000,
  });

  const ids = listKeepaliveAgents(state, "root").map((item) => item.agentId).sort();
  assert.deepEqual(ids, ["grand-active", "grand-waiting"]);
});

test("formatT3KeepaliveMessage formats active and reply-pending lines and caps long lists", () => {
  const text = formatT3KeepaliveMessage([
    { agentId: "a1", name: "owner-1", state: "open", activity: "tool", status: "active", pendingReplyCount: 1 },
    { agentId: "a2", name: "owner-2", state: "open", activity: "idle", status: "idle", pendingReplyCount: 2 },
  ]);
  assert.match(text, /^\[pi-subagent keepalive\]/);
  assert.match(text, /routine host keepalive, not a watchdog alert/);
  assert.match(text, /- owner-1 \(a1\): active \(tool\) · 1 pending reply/);
  assert.match(text, /- owner-2 \(a2\): idle · 2 pending replies/);

  const many = Array.from({ length: 25 }, (_, index) => ({
    agentId: `id-${index}`,
    name: `worker-${index}`,
    state: "open" as const,
    activity: "generating" as const,
    status: "active" as const,
    pendingReplyCount: 0,
  }));
  assert.match(formatT3KeepaliveMessage(many), /- \.\.\. and 5 more$/);
});

test("controller stays inactive outside T3 or on historical forks", () => {
  const nonT3 = fixture({ env: {} });
  nonT3.child("a");
  nonT3.state.markStarted("a", { observedAt: "now" });
  nonT3.state.markActivity("a", "generating");
  nonT3.controller.attach(nonT3.ctx, nonT3.state, "root", false);
  nonT3.scheduler.advance(T3_KEEPALIVE_IDLE_MS * 2);
  assert.equal(nonT3.sent.length, 0);
  assert.equal(nonT3.scheduler.pending(), 0);

  const hist = fixture();
  hist.child("a");
  hist.state.markStarted("a", { observedAt: "now" });
  hist.state.markActivity("a", "generating");
  hist.controller.attach(hist.ctx, hist.state, "root", true);
  hist.controller.markTurnRunning(hist.ctx);
  hist.controller.markTurnSettled(hist.ctx);
  hist.scheduler.advance(T3_KEEPALIVE_IDLE_MS * 2);
  assert.equal(hist.sent.length, 0);
  assert.equal(hist.scheduler.pending(), 0);
  assert.equal(hist.turnStore.size, 0);
});

test("controller wakes root after 20 idle minutes for open+idle child with 40-minute expectsReply, and cancels once answered", () => {
  const { scheduler, state, child, sent, ctx, controller } = fixture();
  child("owner-yt");
  state.markStarted("owner-yt", { observedAt: "now" });
  const req = state.acceptMessage({
    fromAgentId: "root",
    toAgentId: "owner-yt",
    text: "fix youtube",
    expectsReply: true,
    replyWithinMs: 40 * 60 * 1000,
  });

  controller.attach(ctx, state, "root", false);
  assert.equal(scheduler.pending(), 1);

  scheduler.advance(T3_KEEPALIVE_IDLE_MS - 1);
  assert.equal(sent.length, 0);

  scheduler.advance(1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.message.customType, T3_KEEPALIVE_TYPE);
  assert.equal(sent[0]!.message.display, true);
  assert.deepEqual(sent[0]!.options, { triggerTurn: true, deliverAs: "followUp" });
  assert.match(sent[0]!.message.content, /owner-yt/);

  // Simulate the keepalive starting and settling a root turn
  controller.markTurnRunning(ctx);
  assert.equal(scheduler.pending(), 0);
  scheduler.advance(30_000);
  controller.markTurnSettled(ctx);
  assert.equal(scheduler.pending(), 1);

  // Child finishes and sends correlated reply before the next 20 minutes elapse
  scheduler.advance(19 * 60 * 1000);
  state.markMessageDone(req.messageId, "now");
  assert.equal(scheduler.pending(), 0);

  scheduler.advance(T3_KEEPALIVE_IDLE_MS * 2);
  assert.equal(sent.length, 1);
  controller.dispose();
});

test("controller does not fire during a long root turn and waits a full interval after settle", () => {
  const { scheduler, state, child, sent, ctx, controller } = fixture();
  child("worker");
  state.markStarted("worker", { observedAt: "now" });
  state.markActivity("worker", "tool");
  controller.attach(ctx, state, "root", false);

  controller.markTurnRunning(ctx);
  scheduler.advance(T3_KEEPALIVE_IDLE_MS * 2);
  assert.equal(sent.length, 0);

  controller.markTurnSettled(ctx);
  scheduler.advance(T3_KEEPALIVE_IDLE_MS - 1);
  assert.equal(sent.length, 0);
  scheduler.advance(1);
  assert.equal(sent.length, 1);
  controller.dispose();
});

test("controller backs off a full interval if keepalive did not start a turn and survives sendMessage errors", () => {
  let failOnce = true;
  const { scheduler, state, child, sent, ctx, controller } = fixture({
    sendHook: () => {
      if (failOnce) { failOnce = false; throw new Error("transient send failure"); }
    },
  });
  child("worker");
  state.markStarted("worker", { observedAt: "now" });
  state.markActivity("worker", "generating");
  controller.attach(ctx, state, "root", false);

  scheduler.advance(T3_KEEPALIVE_IDLE_MS);
  assert.equal(sent.length, 1);
  scheduler.advance(T3_KEEPALIVE_IDLE_MS - 1);
  assert.equal(sent.length, 1);
  scheduler.advance(1);
  assert.equal(sent.length, 2);
  controller.dispose();
});

test("controller retries shortly when deadline lands while ctx.isIdle() is transiently false without spinning on child updates", () => {
  const { scheduler, state, child, sent, ctx, controller, setIdle } = fixture();
  child("worker");
  state.markStarted("worker", { observedAt: "now" });
  state.markActivity("worker", "generating");
  controller.attach(ctx, state, "root", false);

  setIdle(false);
  scheduler.advance(T3_KEEPALIVE_IDLE_MS);
  assert.equal(sent.length, 0);
  assert.equal(scheduler.pending(), 1);

  // Child activity transitions while waiting for retry must not spin-reset to delay 0
  state.markActivity("worker", "tool");
  state.markActivity("worker", "generating");
  scheduler.advance(T3_KEEPALIVE_RETRY_MS - 1);
  assert.equal(sent.length, 0);

  // Becoming idle lets the retry deliver the keepalive
  setIdle(true);
  scheduler.advance(1);
  assert.equal(sent.length, 1);
  controller.dispose();
});

test("reload preserves the idle deadline while quit clears turn state and stops timers", () => {
  const turnStore = new Map<string, KeepaliveTurnState>();
  const gen1 = fixture({ turnStore });
  gen1.child("worker");
  gen1.state.markStarted("worker", { observedAt: "now" });
  gen1.state.markActivity("worker", "tool");
  gen1.controller.attach(gen1.ctx, gen1.state, "root", false);

  // 15 minutes idle in generation 1, then reload
  gen1.scheduler.advance(15 * 60 * 1000);
  gen1.controller.dispose({ preserveTurnState: true });
  // Generation 1 must never fire after dispose
  gen1.scheduler.advance(T3_KEEPALIVE_IDLE_MS);
  assert.equal(gen1.sent.length, 0);
  assert.equal(turnStore.has("keepalive-session"), true);

  // Generation 2 attaches at the 15-minute mark on the same monotonic clock
  const gen2 = fixture({ turnStore });
  gen2.scheduler.nowMs = 1_000_000 + 15 * 60 * 1000;
  gen2.child("worker");
  gen2.state.markStarted("worker", { observedAt: "now" });
  gen2.state.markActivity("worker", "tool");
  gen2.controller.attach(gen2.ctx, gen2.state, "root", false);

  gen2.scheduler.advance(5 * 60 * 1000 - 1);
  assert.equal(gen2.sent.length, 0);
  gen2.scheduler.advance(1);
  assert.equal(gen2.sent.length, 1);

  // Non-reload dispose clears stored turn state
  gen2.controller.dispose();
  assert.equal(turnStore.has("keepalive-session"), false);
});

test("resumeKeepaliveTurnState clears a stale running flag when Pi is idle after reload", () => {
  const resumed = resumeKeepaliveTurnState({ running: true, lastSettledAt: 100 }, true, 500);
  assert.deepEqual(resumed, { running: false, lastSettledAt: 500 });

  const preserved = resumeKeepaliveTurnState({ running: false, lastSettledAt: 100, lastKeepaliveAt: 200 }, true, 500);
  assert.deepEqual(preserved, { running: false, lastSettledAt: 100, lastKeepaliveAt: 200 });
});

test("rootExtension registers T3 keepalive renderer and cleans up cleanly on session_shutdown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-t3-keepalive-ext-"));
  const prevThreadId = process.env.T3CODE_THREAD_ID;
  process.env.T3CODE_THREAD_ID = "thread-ext-test";
  try {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const renderers = new Set<string>();
    const entries: NativeEntry[] = [];
    const sent: SentMessage[] = [];
    const pi = {
      on: (name: string, fn: (...args: unknown[]) => unknown) => { handlers.set(name, fn); },
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      registerMessageRenderer: (type: string) => { renderers.add(type); },
      sendMessage: (message: SentMessage["message"], options: SentMessage["options"] = {}) => { sent.push({ message, options }); },
      appendEntry: (customType: string, data: unknown) => {
        entries.push({ type: "custom", id: String(entries.length + 1), timestamp: new Date().toISOString(), customType, data });
      },
      getSessionName: () => "Root",
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;

    rootExtension(pi);
    assert.ok(renderers.has(T3_KEEPALIVE_TYPE), "keepalive message renderer should be registered");

    const sessionFile = join(dir, "root.jsonl");
    const ctx = {
      cwd: dir,
      mode: "rpc",
      isIdle: () => true,
      hasUI: false,
      scopedModels: [],
      ui: { notify() {}, setStatus() {}, setWidget() {} },
      sessionManager: {
        getSessionId: () => "ext-session-1",
        getSessionFile: () => sessionFile,
        getEntries: () => entries,
        getBranch: () => entries,
        getHeader: () => ({}),
      },
    } as unknown as ExtensionContext;

    await (handlers.get("session_start") as (event: { reason: string }, ctx: ExtensionContext) => Promise<void>)({ reason: "startup" }, ctx);
    (handlers.get("agent_start") as (event: unknown, ctx?: ExtensionContext) => void)({ type: "agent_start" });
    (handlers.get("agent_settled") as (event: unknown, ctx?: ExtensionContext) => void)({ type: "agent_settled", aborted: false });

    const sharedTurns = (globalThis as unknown as Record<symbol, Map<string, KeepaliveTurnState> | undefined>)[
      Symbol.for("pi-subagents.t3-keepalive-turns")
    ];
    assert.equal(sharedTurns?.has("ext-session-1"), true, "turn state should be tracked under T3");

    // Reload shutdown preserves the turn state for the next code generation
    await (handlers.get("session_shutdown") as (event: { reason: string }, ctx: ExtensionContext) => Promise<void>)({ reason: "reload" }, ctx);
    assert.equal(sharedTurns?.has("ext-session-1"), true, "reload must preserve T3 keepalive turn state");

    // Restart and then quit clears the stored turn state
    await (handlers.get("session_start") as (event: { reason: string }, ctx: ExtensionContext) => Promise<void>)({ reason: "reload" }, ctx);
    await (handlers.get("session_shutdown") as (event: { reason: string }, ctx: ExtensionContext) => Promise<void>)({ reason: "quit" }, ctx);
    assert.equal(sharedTurns?.has("ext-session-1"), false, "quit must clear T3 keepalive turn state");
    assert.equal(sent.length, 0);
  } finally {
    if (prevThreadId === undefined) delete process.env.T3CODE_THREAD_ID;
    else process.env.T3CODE_THREAD_ID = prevThreadId;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T3 keepalive renderer renders compact status text and falls back to content when agents list is empty", () => {
  const registered = new Map<string, (message: unknown, options: { expanded: boolean }, theme: unknown) => { render(width: number): string[] }>();
  registerT3KeepaliveRenderer({
    registerMessageRenderer(type: string, renderer: unknown) {
      registered.set(type, renderer as (message: unknown, options: { expanded: boolean }, theme: unknown) => { render(width: number): string[] });
    },
  } as unknown as ExtensionAPI);
  const renderer = registered.get(T3_KEEPALIVE_TYPE);
  assert.ok(renderer, "T3 keepalive renderer should be registered");
  const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
  const rendered = renderer(
    {
      role: "custom",
      customType: T3_KEEPALIVE_TYPE,
      content: "detailed keepalive body",
      details: { rootAgentId: "root", observedAt: "2026-12-03T07:00:00.000Z", agents: [{ agentId: "a" }, { agentId: "b" }] },
    },
    { expanded: false },
    theme,
  ).render(100).join("\n");
  assert.match(rendered, /T3 keepalive · 2 active or reply-pending subagents/);
  assert.doesNotMatch(rendered, /Delivery unconfirmed/);

  const expanded = renderer(
    {
      role: "custom",
      customType: T3_KEEPALIVE_TYPE,
      content: "detailed keepalive body",
      details: { rootAgentId: "root", observedAt: "2026-12-03T07:00:00.000Z", agents: [{ agentId: "a" }, { agentId: "b" }] },
    },
    { expanded: true },
    theme,
  ).render(100).join("\n");
  assert.match(expanded, /detailed keepalive body/);
  assert.match(expanded, /Time: 2026-12-03T07:00:00\.000Z/);
  assert.doesNotMatch(expanded, /Delivery unconfirmed/);

  const fallback = renderer(
    {
      role: "custom",
      customType: T3_KEEPALIVE_TYPE,
      content: "fallback keepalive body",
      details: { rootAgentId: "root" },
    },
    { expanded: false },
    theme,
  ).render(100).join("\n");
  assert.match(fallback, /fallback keepalive body/);
});
