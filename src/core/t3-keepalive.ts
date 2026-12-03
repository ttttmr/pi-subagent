import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { agentExecutionObservation, type AgentStatusBucket } from "./agent-observation.ts";
import type { StateCore } from "./state.ts";
import { boundedText, type AgentActivity, type AgentState } from "./types.ts";
import { pendingReplyRequests, type DeadlineScheduler } from "./watchdog.ts";

/**
 * T3 Code releases an idle Pi RPC provider session after 30 minutes and kills
 * the Pi process, which takes every live subagent down with `parent_exit`.
 * Wake the root session before that deadline while descendants are still
 * working or open with an unanswered tree `expectsReply` request, independent
 * of each request's business `replyWithinMs` watchdog.
 */
export const T3_KEEPALIVE_IDLE_MS = 20 * 60 * 1000;
/** Short re-check when the idle deadline fires while Pi is transiently non-idle (e.g. compaction). */
export const T3_KEEPALIVE_RETRY_MS = 10_000;
export const T3_KEEPALIVE_TYPE = "pi-subagent-t3-keepalive";

const MAX_LISTED_AGENTS = 20;
const TURN_STATE_KEY = Symbol.for("pi-subagents.t3-keepalive-turns");

/** Monotonic clock + unref'd timer scheduler so wall-clock jumps cannot postpone a keepalive. */
export const monotonicKeepaliveScheduler: DeadlineScheduler = {
  now: () => performance.now(),
  schedule: (fn, delayMs) => {
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    return timer;
  },
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** T3 Code sets T3CODE_THREAD_ID on every Pi RPC process it launches. */
export function isRunningUnderT3(env: NodeJS.ProcessEnv, mode: string | undefined): boolean {
  return mode === "rpc" && typeof env.T3CODE_THREAD_ID === "string" && env.T3CODE_THREAD_ID.length > 0;
}

/** Root turn state tracked from `agent_start` / `agent_settled` in monotonic scheduler time. */
export interface KeepaliveTurnState {
  running: boolean;
  /** When the last root turn settled, or when this session opened if none has settled yet. */
  lastSettledAt: number;
  /** Last keepalive sent; avoids resending before another full interval if no turn started. */
  lastKeepaliveAt?: number;
}

/**
 * Preserve the idle clock across an in-process reload because T3's idle timer
 * does not reset on Pi extension reload. Drop a stale `running` flag if Pi is
 * already idle when the new generation attaches.
 */
export function resumeKeepaliveTurnState(
  saved: KeepaliveTurnState | undefined,
  agentIdle: boolean,
  now: number,
): KeepaliveTurnState {
  if (!saved) return { running: !agentIdle, lastSettledAt: now };
  if (saved.running && agentIdle) return { ...saved, running: false, lastSettledAt: now };
  if (!saved.running && !agentIdle) return { ...saved, running: true };
  return { ...saved };
}

export function keepaliveDueAt(turn: KeepaliveTurnState, idleMs = T3_KEEPALIVE_IDLE_MS): number {
  const idleSince = Math.max(turn.lastSettledAt, turn.lastKeepaliveAt ?? -Infinity);
  return idleSince + idleMs;
}

export interface KeepaliveAgentSummary {
  agentId: string;
  name: string;
  state: AgentState;
  activity: AgentActivity;
  status: AgentStatusBucket;
  pendingReplyCount: number;
}

/**
 * Descendants that require keeping the T3 root session alive:
 * 1. Any non-closed descendant currently active (`generating`, `tool`, `compacting`, `retrying`, `starting`, `closing`), or
 * 2. Any `open` descendant (including `idle`, e.g. waiting on a background tmux task) that still owes a correlated reply
 *    for an in-tree `expectsReply` request.
 *
 * Open+idle descendants with no unanswered incoming reply obligation do not keep the session alive,
 * nor do stopped/closed/unknown descendants or upward requests where the root owes the child a reply.
 */
export function listKeepaliveAgents(state: StateCore, selfId: string): KeepaliveAgentSummary[] {
  const descendants = state
    .getAgents()
    .filter((agent) => agent.agentId !== selfId && agent.parentAgentId !== null && agent.state !== "closed");
  if (!descendants.length) return [];

  const treeIds = new Set([selfId, ...descendants.map((agent) => agent.agentId)]);
  const pendingByRecipient = new Map<string, number>();
  for (const { message } of pendingReplyRequests(state.getMessages())) {
    if (message.peer) continue;
    if (!treeIds.has(message.fromAgentId) || !treeIds.has(message.toAgentId)) continue;
    if (message.toAgentId === selfId) continue;
    pendingByRecipient.set(message.toAgentId, (pendingByRecipient.get(message.toAgentId) ?? 0) + 1);
  }

  const result: KeepaliveAgentSummary[] = [];
  for (const agent of descendants) {
    const { active, status } = agentExecutionObservation(agent.state, agent.activity);
    const pendingReplyCount = pendingByRecipient.get(agent.agentId) ?? 0;
    if (active || (agent.state === "open" && pendingReplyCount > 0)) {
      result.push({
        agentId: agent.agentId,
        name: agent.name,
        state: agent.state,
        activity: agent.activity,
        status,
        pendingReplyCount,
      });
    }
  }
  return result;
}

/** Plain, secret-free keepalive text (names, IDs and execution/reply counts only). */
export function formatT3KeepaliveMessage(agents: readonly KeepaliveAgentSummary[]): string {
  const shown = agents.slice(0, MAX_LISTED_AGENTS);
  const lines = shown.map((agent) => {
    const statusText = agent.status === "active" && agent.state === "open"
      ? `active (${agent.activity})`
      : agent.status;
    const replyText = agent.pendingReplyCount > 0
      ? ` · ${agent.pendingReplyCount} pending ${agent.pendingReplyCount === 1 ? "reply" : "replies"}`
      : "";
    return `- ${boundedText(agent.name, 128, agent.agentId)} (${agent.agentId}): ${statusText}${replyText}`;
  });
  if (agents.length > MAX_LISTED_AGENTS) lines.push(`- ... and ${agents.length - MAX_LISTED_AGENTS} more`);
  return [
    `[pi-subagent keepalive] Keeping this T3 session alive while ${agents.length} subagent${agents.length === 1 ? "" : "s"} remain active or owe a reply (routine host keepalive, not a watchdog alert — no action needed unless you want to inspect):`,
    ...lines,
  ].join("\n");
}

function sharedTurnStore(): Map<string, KeepaliveTurnState> {
  const holder = globalThis as unknown as Record<symbol, Map<string, KeepaliveTurnState> | undefined>;
  return (holder[TURN_STATE_KEY] ??= new Map<string, KeepaliveTurnState>());
}

export interface T3KeepaliveOptions {
  scheduler?: DeadlineScheduler;
  env?: NodeJS.ProcessEnv;
  idleMs?: number;
  retryMs?: number;
  turnStore?: Map<string, KeepaliveTurnState>;
  wallClock?: () => number;
}

function isContextIdle(ctx: ExtensionContext): boolean {
  return typeof ctx.isIdle === "function" ? ctx.isIdle() : true;
}

/**
 * Event-driven T3 keepalive for the root Pi session. Schedules a single unref'd
 * timer only when idle under T3 with eligible descendants; cancels immediately
 * when a turn starts or the last eligible descendant settles/closes.
 */
export class T3KeepaliveController {
  private readonly scheduler: DeadlineScheduler;
  private readonly env: NodeJS.ProcessEnv;
  private readonly idleMs: number;
  private readonly retryMs: number;
  private readonly turnStore: Map<string, KeepaliveTurnState>;
  private readonly wallClock: () => number;

  private context?: ExtensionContext;
  private state?: StateCore;
  private selfId = "";
  private sessionId?: string;
  private unsubscribe?: () => void;
  private timerHandle?: unknown;
  private scheduledDueAt?: number;
  private scheduledRetry = false;

  constructor(private readonly pi: Pick<ExtensionAPI, "sendMessage">, options: T3KeepaliveOptions = {}) {
    this.scheduler = options.scheduler ?? monotonicKeepaliveScheduler;
    this.env = options.env ?? process.env;
    this.idleMs = options.idleMs ?? T3_KEEPALIVE_IDLE_MS;
    this.retryMs = options.retryMs ?? T3_KEEPALIVE_RETRY_MS;
    this.turnStore = options.turnStore ?? sharedTurnStore();
    this.wallClock = options.wallClock ?? (() => Date.now());
  }

  attach(ctx: ExtensionContext, state: StateCore | undefined, selfId: string, historical: boolean): void {
    this.detach();
    if (!state || historical || !isRunningUnderT3(this.env, ctx.mode)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const now = this.scheduler.now();
    const turn = resumeKeepaliveTurnState(this.turnStore.get(sessionId), isContextIdle(ctx), now);
    this.turnStore.set(sessionId, turn);
    this.context = ctx;
    this.state = state;
    this.selfId = selfId;
    this.sessionId = sessionId;
    this.unsubscribe = state.subscribe(() => this.reconcile());
    this.reconcile();
  }

  markTurnRunning(ctx?: Pick<ExtensionContext, "mode" | "sessionManager">): void {
    const resolved = ctx ?? this.context;
    if (!resolved || !isRunningUnderT3(this.env, resolved.mode)) return;
    const sessionId = resolved.sessionManager?.getSessionId();
    if (!sessionId || this.sessionId !== sessionId) return;
    const current = this.turnStore.get(sessionId);
    this.turnStore.set(sessionId, {
      running: true,
      lastSettledAt: current?.lastSettledAt ?? this.scheduler.now(),
      ...(current?.lastKeepaliveAt === undefined ? {} : { lastKeepaliveAt: current.lastKeepaliveAt }),
    });
    this.cancelTimer();
  }

  markTurnSettled(ctx?: Pick<ExtensionContext, "mode" | "sessionManager">): void {
    const resolved = ctx ?? this.context;
    if (!resolved || !isRunningUnderT3(this.env, resolved.mode)) return;
    const sessionId = resolved.sessionManager?.getSessionId();
    if (!sessionId || this.sessionId !== sessionId) return;
    const now = this.scheduler.now();
    const current = this.turnStore.get(sessionId);
    this.turnStore.set(sessionId, {
      running: false,
      lastSettledAt: now,
      ...(current?.lastKeepaliveAt === undefined ? {} : { lastKeepaliveAt: current.lastKeepaliveAt }),
    });
    this.reconcile();
  }

  dispose(options: { preserveTurnState?: boolean; sessionId?: string } = {}): void {
    const targetSessionId = options.sessionId ?? this.sessionId;
    this.detach();
    if (!options.preserveTurnState && targetSessionId) {
      this.turnStore.delete(targetSessionId);
    }
  }

  private detach(): void {
    this.cancelTimer();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.context = undefined;
    this.state = undefined;
    this.selfId = "";
    this.sessionId = undefined;
  }

  private cancelTimer(): void {
    if (this.timerHandle !== undefined) {
      this.scheduler.cancel(this.timerHandle);
      this.timerHandle = undefined;
    }
    this.scheduledDueAt = undefined;
    this.scheduledRetry = false;
  }

  private reconcile(): void {
    if (!this.context || !this.state || !this.sessionId) {
      this.cancelTimer();
      return;
    }
    const turn = this.turnStore.get(this.sessionId);
    if (!turn || turn.running) {
      this.cancelTimer();
      return;
    }
    const agents = listKeepaliveAgents(this.state, this.selfId);
    if (!agents.length) {
      this.cancelTimer();
      return;
    }
    const dueAt = keepaliveDueAt(turn, this.idleMs);
    if (this.timerHandle !== undefined) {
      if (this.scheduledRetry && dueAt <= this.scheduler.now()) return;
      if (!this.scheduledRetry && this.scheduledDueAt === dueAt) return;
    }
    this.scheduleAt(dueAt, false);
  }

  private scheduleAt(dueAt: number, isRetry: boolean): void {
    this.cancelTimer();
    const delay = Math.max(0, dueAt - this.scheduler.now());
    let handle: unknown;
    handle = this.scheduler.schedule(() => {
      if (this.timerHandle !== handle) return;
      this.timerHandle = undefined;
      this.scheduledDueAt = undefined;
      this.scheduledRetry = false;
      this.onDue();
    }, delay);
    this.timerHandle = handle;
    this.scheduledDueAt = dueAt;
    this.scheduledRetry = isRetry;
  }

  private onDue(): void {
    if (!this.context || !this.state || !this.sessionId) return;
    const turn = this.turnStore.get(this.sessionId);
    if (!turn || turn.running) return;
    const agents = listKeepaliveAgents(this.state, this.selfId);
    if (!agents.length) return;
    if (!isContextIdle(this.context)) {
      // Pi is transiently busy outside a tracked turn (e.g. prompt prep or compaction);
      // re-check shortly rather than dropping the keepalive or spinning.
      this.scheduleAt(this.scheduler.now() + this.retryMs, true);
      return;
    }
    const now = this.scheduler.now();
    turn.lastKeepaliveAt = now;
    try {
      this.pi.sendMessage(
        {
          customType: T3_KEEPALIVE_TYPE,
          content: formatT3KeepaliveMessage(agents),
          display: true,
          details: {
            source: "extension",
            notUserInput: true,
            rootAgentId: this.selfId,
            observedAt: new Date(this.wallClock()).toISOString(),
            agents,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      /* keepalive is best-effort and must never surface as an unhandled exception */
    }
    // Re-arm for the next interval in case sendMessage does not start a turn;
    // once agent_start arrives, markTurnRunning cancels this timer immediately.
    this.reconcile();
  }
}
