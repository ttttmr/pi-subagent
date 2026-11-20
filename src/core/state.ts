import { randomIds, systemClock } from "./ids.ts";
import { isStateEnvelope, STATE_CUSTOM_TYPE } from "../native/state-store.ts";
import type {
  AgentActivity, AgentConfigureInput, AgentCreateInput, AgentRecord, AgentProfileSnapshot, Clock, IdFactory, MessagePeer, MessageRecord,
  NativeStatePort, PeerInboundInput, PeerOutboundInput, RuntimeFault, RuntimeObservation, SendInput, StateEnvelope, StopReason,
} from "./types.ts";
import { AGENT_PROFILE_NAME_MAX, ENVELOPE_UNSAFE_PATTERN, PEER_CWD_MAX, PEER_NAME_MAX, PEER_ROOT_SESSION_ID_PATTERN, AGENT_PROFILE_PROMPT_MAX, AGENT_STATES, AGENT_THINKING_LEVELS, DEFAULT_REPLY_WITHIN_MS, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS, boundedText } from "./types.ts";

export class StateError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "StateError";
  }
}

/** What a reload of the same root carried over alive; see the StateCore constructor. */
export interface LiveRestore {
  agentIds?: ReadonlySet<string>;
  messageIds?: ReadonlySet<string>;
  /** Agents in the pending-exit ledger: whatever the log says, unknown (never wakeable) until confirmed gone. */
  unconfirmedAgentIds?: ReadonlySet<string>;
}

export interface QueryOptions { limit?: number; page?: number; order?: "newest" | "oldest" }
export interface RestoreDiagnostics { malformed: number; ignoredRoot: number; duplicateSequence: number }

/**
 * Tool-facing record: compact views carry the profile as a plain name string,
 * matching agentSummary/agentActionView. The frozen prompt body (up to 32 KiB)
 * is only exposed through `agent_status` detail and `agent_profiles` lookups.
 */
export function boundedAgent(agent: AgentRecord) {
  const { profile, ...rest } = agent;
  return { ...rest, ...(profile ? { profile: profile.name } : {}) };
}

/**
 * Action receipts confirm an outcome; they are not the record dump. Plumbing
 * fields (rootSessionId, childSessionFile, lastObservation, timestamps) stay on
 * `agent_status`, the designated detail view — while recent failure evidence
 * rides along, so closing or resuming a faulted agent never forces a status
 * call just to learn why it ended.
 */
export function agentActionView(agent: AgentRecord) {
  return {
    agentId: agent.agentId, name: agent.name, parentAgentId: agent.parentAgentId,
    state: agent.state, activity: agent.activity, ...(agent.profile ? { profile: agent.profile.name } : {}),
    cwd: agent.cwd,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.thinkingLevel !== undefined ? { thinkingLevel: agent.thinkingLevel } : {}),
    ...(agent.stopReason ? { stopReason: agent.stopReason } : {}),
    ...(agent.closedAt ? { closedAt: agent.closedAt } : {}),
    ...(agent.lastTurnError ? { lastTurnError: agent.lastTurnError } : {}),
    ...(agent.lastRuntimeFault ? { lastRuntimeFault: agent.lastRuntimeFault } : {}),
  };
}

export function agentQueryLimit(options: QueryOptions): number {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new StateError("QUERY_LIMIT_INVALID", "limit must be 1..100");
  return limit;
}

/** State filtering is opt-in; an empty or unknown list is rejected instead of silently returning nothing. */
export function agentQueryStates(states: readonly string[]): readonly string[] {
  if (!Array.isArray(states) || states.length === 0 || !states.every((state) => AGENT_STATES.includes(state))) {
    throw new StateError("QUERY_STATES_INVALID", `states must be a non-empty subset of ${AGENT_STATES.join(",")}`);
  }
  return states;
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function validText(value: unknown, max = 4096): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= max;
}
function clone<T>(value: T): T { return structuredClone(value); }

/** Project legacy Agent fields without writing a migration or restoring live observations. */
export function decodeAgentRecord(value: unknown, version: 1 | 2): AgentRecord | undefined {
  const item = objectRecord(value);
  if (!item || !validText(item.agentId, 256) || !(item.parentAgentId === null || validText(item.parentAgentId, 256)) ||
    !validText(item.rootSessionId, 256) || !validText(item.childSessionFile) || !validText(item.cwd) ||
    !validText(item.createdAt) || !validText(item.updatedAt)) return;
  const model = objectRecord(item.model);
  if (item.model !== undefined && (!model || !validText(model.provider, 256) || !validText(model.id, 256))) return;
  if (item.thinkingLevel !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(item.thinkingLevel))) return;
  const state = version === 1 ? (["idle", "running"].includes(String(item.status)) ? "open" : item.status) : item.state;
  const activity = version === 1 ? (item.status === "running" ? "generating" : "idle") : item.activity;
  if (!AGENT_STATES.includes(String(state)) ||
    !["idle", "generating", "tool", "compacting", "retrying", "unknown"].includes(String(activity))) return;
  const name = version === 1 && item.name === undefined ? `Agent ${item.agentId}` : item.name;
  if (!validText(name, 256) || !name.trim()) return;
  if (item.stopReason !== undefined && !["parent_exit", "normal", "spawn_failed", "close", "unknown"].includes(String(item.stopReason))) return;
  const observation = objectRecord(item.lastObservation);
  if (item.lastObservation !== undefined && (!observation || !validText(observation.observedAt))) return;
  const turnError = objectRecord(item.lastTurnError);
  if (item.lastTurnError !== undefined && (!turnError || !validText(turnError.error) || !validText(turnError.observedAt))) return;
  const runtimeFault = objectRecord(item.lastRuntimeFault);
  if (item.lastRuntimeFault !== undefined && (!runtimeFault || !validText(runtimeFault.code, 256) || !["process", "protocol", "transport", "control", "persistence"].includes(String(runtimeFault.phase)) || !validText(runtimeFault.message) || !validText(runtimeFault.observedAt))) return;
  if (item.closedAt !== undefined && !validText(item.closedAt)) return;
  const fork = objectRecord(item.fork);
  if (item.fork !== undefined && (!fork || !validText(fork.agentId, 256) || !validText(fork.sessionFile) ||
    (fork.entryId !== undefined && !validText(fork.entryId, 256)))) return;
  const profileItem = objectRecord(item.profile);
  if (item.profile !== undefined && (!profileItem || !validText(profileItem.name, AGENT_PROFILE_NAME_MAX) ||
    (profileItem.prompt !== undefined && !validText(profileItem.prompt, AGENT_PROFILE_PROMPT_MAX)))) return;
  const profile: AgentProfileSnapshot | undefined = profileItem
    ? { name: profileItem.name as string, ...(profileItem.prompt !== undefined ? { prompt: profileItem.prompt as string } : {}) }
    : undefined;
  return {
    agentId: item.agentId, name, parentAgentId: item.parentAgentId, rootSessionId: item.rootSessionId,
    childSessionFile: item.childSessionFile, cwd: item.cwd,
    model: model ? { provider: model.provider as string, id: model.id as string } : undefined,
    thinkingLevel: item.thinkingLevel as string | undefined,
    ...(profile ? { profile } : {}),
    ...(fork ? { fork: { agentId: fork.agentId as string, sessionFile: fork.sessionFile as string, ...(fork.entryId === undefined ? {} : { entryId: fork.entryId as string }) } } : {}),
    state: state as AgentRecord["state"], activity: activity as AgentActivity,
    activitySince: validText(item.activitySince) && Number.isFinite(Date.parse(item.activitySince)) ? item.activitySince : undefined,
    currentTool: validText(item.currentTool, 128) ? item.currentTool : undefined,
    stopReason: item.stopReason as StopReason | undefined,
    createdAt: item.createdAt, updatedAt: item.updatedAt,
    lastObservation: observation ? clone(observation) as unknown as RuntimeObservation : undefined,
    lastTurnError: turnError ? { error: String(turnError.error), observedAt: String(turnError.observedAt) } : undefined,
    lastRuntimeFault: runtimeFault ? { code: String(runtimeFault.code), phase: String(runtimeFault.phase) as RuntimeFault["phase"], message: String(runtimeFault.message), observedAt: String(runtimeFault.observedAt) } : undefined,
    closedAt: item.closedAt as string | undefined,
  };
}

/** Legacy reply semantics remain history only; no task IDs or automatic replay. */
/** Canonical `toISOString()` form only: peer time comparisons are never made on free-form strings. */
export function isCanonicalIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

/** Sanitize a self-claimed peer string; control characters and newlines never survive. */
function cleanPeerText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = boundedText(value, max, "");
  return text.length > 0 ? text : undefined;
}

/** Strict peer decode: unknown keys, bad lengths, or a bad socket key reject the whole record. */
function decodeMessagePeer(value: unknown): MessagePeer | undefined {
  const item = objectRecord(value);
  if (!item || Object.keys(item).some((key) => !["agentId", "rootSessionId", "name", "cwd", "direction"].includes(key))) return;
  if (!validText(item.agentId, 256) || ENVELOPE_UNSAFE_PATTERN.test(item.agentId) || typeof item.rootSessionId !== "string" || !PEER_ROOT_SESSION_ID_PATTERN.test(item.rootSessionId)) return;
  if (item.direction !== "outbound" && item.direction !== "inbound") return;
  if (item.name !== undefined && !validText(item.name, PEER_NAME_MAX)) return;
  if (item.cwd !== undefined && !validText(item.cwd, PEER_CWD_MAX)) return;
  return {
    agentId: item.agentId, rootSessionId: item.rootSessionId, direction: item.direction,
    ...(item.name === undefined ? {} : { name: item.name as string }), ...(item.cwd === undefined ? {} : { cwd: item.cwd as string }),
  };
}

export function decodeMessageRecord(value: unknown, version: 1 | 2): MessageRecord | undefined {
  const item = objectRecord(value);
  if (!item || !validText(item.messageId, 256) || !validText(item.fromAgentId, 256) || !validText(item.toAgentId, 256) ||
    !validText(item.text, 65_536) || !validText(item.createdAt) || !validText(item.updatedAt)) return;
  if (version === 1 && !["message", "question", "reply"].includes(String(item.kind))) return;
  const status = version === 1 && item.status === "responded" ? "delivered" : item.status;
  const delivery = version === 1 ? "followUp" : item.delivery;
  if (!["accepted", "delivered", "dropped", "failed", "unknown"].includes(String(status)) || !["steer", "followUp"].includes(String(delivery))) return;
  if (item.error !== undefined && typeof item.error !== "string") return;
  if (item.legacyWatchdog !== undefined && item.legacyWatchdog !== true) return;
  const legacyReplyWithinMs = item.doneWithinMs;
  const replyWithinMs = item.replyWithinMs ?? legacyReplyWithinMs;
  if (item.replyWithinMs !== undefined && item.doneWithinMs !== undefined) return;
  const expectsReply = item.expectsReply === undefined ? replyWithinMs !== undefined : item.expectsReply;
  if (typeof expectsReply !== "boolean" || (!expectsReply && replyWithinMs !== undefined)) return;
  if (replyWithinMs !== undefined && (typeof replyWithinMs !== "number" || !Number.isInteger(replyWithinMs) || replyWithinMs < REPLY_WITHIN_MIN_MS || replyWithinMs > REPLY_WITHIN_MAX_MS)) return;
  if (item.replyToMessageId !== undefined && !validText(item.replyToMessageId, 256)) return;
  // Legacy v1 records predate peers; a peer field there is malformed, not a peer message.
  if (item.peer !== undefined && version === 1) return;
  const peer = item.peer === undefined ? undefined : decodeMessagePeer(item.peer);
  if (item.peer !== undefined && !peer) return;
  if (item.readAt !== undefined && !validText(item.readAt)) return;
  if (item.doneAt !== undefined && !validText(item.doneAt)) return;
  if (item.completionCancelledAt !== undefined && !validText(item.completionCancelledAt)) return;
  const legacyReplyDueAt = item.deadlineAt;
  const replyDueAt = item.replyDueAt ?? legacyReplyDueAt;
  const legacyReplyAlertedAt = item.deadlineAlertedAt;
  const replyAlertedAt = item.replyAlertedAt ?? legacyReplyAlertedAt;
  const legacyReplyAlertCount = item.deadlineAlertCount;
  const replyAlertCount = item.replyAlertCount ?? legacyReplyAlertCount;
  const legacyWatchdog = item.legacyWatchdog === true || legacyReplyWithinMs !== undefined || legacyReplyDueAt !== undefined || legacyReplyAlertedAt !== undefined || legacyReplyAlertCount !== undefined;
  if (item.replyDueAt !== undefined && item.deadlineAt !== undefined) return;
  if (item.replyAlertedAt !== undefined && item.deadlineAlertedAt !== undefined) return;
  if (item.replyAlertCount !== undefined && item.deadlineAlertCount !== undefined) return;
  if (replyDueAt !== undefined && !validText(replyDueAt)) return;
  if (replyAlertedAt !== undefined && !validText(replyAlertedAt)) return;
  if (replyAlertCount !== undefined && (typeof replyAlertCount !== "number" || !Number.isInteger(replyAlertCount) || replyAlertCount < 1 || replyAlertCount > Number.MAX_SAFE_INTEGER)) return;
  return {
    messageId: item.messageId, fromAgentId: item.fromAgentId, toAgentId: item.toAgentId, text: item.text,
    delivery: delivery as MessageRecord["delivery"], status: status as MessageRecord["status"],
    createdAt: item.createdAt, updatedAt: item.updatedAt, error: item.error as string | undefined,
    ...(legacyWatchdog ? { legacyWatchdog: true } : {}),
    ...(peer ? { peer } : {}),
    expectsReply,
    replyToMessageId: item.replyToMessageId as string | undefined,
    replyWithinMs: replyWithinMs as number | undefined,
    readAt: item.readAt as string | undefined, doneAt: item.doneAt as string | undefined,
    completionCancelledAt: item.completionCancelledAt as string | undefined,
    replyDueAt: replyDueAt as string | undefined,
    replyAlertedAt: replyAlertedAt as string | undefined,
    replyAlertCount: replyAlertCount as number | undefined,
  };
}

/** Native append-only entries are the sole tree registry; maps are rebuildable views. */
export class StateCore {
  private sequence = 0;
  private readonly listeners = new Set<() => void>();

  /** Notify read-only observers after committed map updates; observer errors never affect coordination. */
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notifyObservers(): void { for (const listener of this.listeners) try { listener(); } catch { /* UI observers do not own state transitions. */ } }
  private readonly publicText = new Map<string, string>();
  /** Bounded, ephemeral public output only; never append streaming tokens to the registry. */
  appendPublicText(agentId: string, delta: string): void {
    if (this.agents.get(agentId)?.state !== "open") return;
    this.publicText.set(agentId, ((this.publicText.get(agentId) ?? "") + delta.slice(-256)).slice(-256));
  }
  getPublicText(agentId: string): string | undefined { return this.publicText.get(agentId); }
  private readonly agents = new Map<string, AgentRecord>();
  private readonly messages = new Map<string, MessageRecord>();
  private diagnostics: RestoreDiagnostics = { malformed: 0, ignoredRoot: 0, duplicateSequence: 0 };

  /**
   * `live` comes from a reload of this same root: `agentIds` are children whose processes were handed over
   * (they keep their open state and activity, and messages awaiting their read stay accepted);
   * `messageIds` are messages still in a handed-over inbox, which stay accepted too.
   */
  constructor(private readonly port: NativeStatePort, private readonly ids: IdFactory = randomIds, private readonly clock: Clock = systemClock, live?: LiveRestore) { this.restore(live); }

  nativeEntries() { return this.port.readEntries(); }

  restore(live?: LiveRestore): RestoreDiagnostics {
    const liveAgentIds = live?.agentIds;
    this.agents.clear(); this.messages.clear(); this.publicText.clear(); this.sequence = 0;
    this.diagnostics = { malformed: 0, ignoredRoot: 0, duplicateSequence: 0 };
    const seenSequences = new Set<number>();
    for (const entry of this.port.readEntries()) {
      if (entry.customType !== STATE_CUSTOM_TYPE) continue;
      if (!isStateEnvelope(entry.data, this.port.rootSessionId)) { this.diagnostics.malformed++; continue; }
      const envelope = entry.data;
      if (seenSequences.has(envelope.sequence)) this.diagnostics.duplicateSequence++;
      seenSequences.add(envelope.sequence);
      this.sequence = Math.max(this.sequence, envelope.sequence);
      if (envelope.recordType === "agent") {
        const agent = decodeAgentRecord(envelope.data, envelope.version);
        if (agent) this.agents.set(agent.agentId, agent); else this.diagnostics.malformed++;
      } else if (envelope.recordType === "message") {
        const message = decodeMessageRecord(envelope.data, envelope.version);
        if (message) this.messages.set(message.messageId, message); else this.diagnostics.malformed++;
      }
      // A validated v1 task envelope is historical: never reconstruct or execute it.
    }
    if (this.diagnostics.malformed || this.diagnostics.duplicateSequence) throw new StateError("STATE_CORRUPT", "invalid or duplicate native state record; automatic recovery refused");
    if (this.agents.size && this.getAgents().filter((agent) => agent.parentAgentId === null).length !== 1) throw new StateError("STATE_CORRUPT", "tree must have exactly one root");
    for (const agent of this.agents.values()) {
      if (agent.rootSessionId !== this.port.rootSessionId) throw new StateError("STATE_CORRUPT", "agent authority mismatch");
      const visited = new Set<string>();
      let current: AgentRecord | undefined = agent;
      while (current) {
        if (visited.has(current.agentId)) throw new StateError("STATE_CORRUPT", "cyclic agent ancestry");
        visited.add(current.agentId);
        if (current.parentAgentId === null) break;
        current = this.agents.get(current.parentAgentId);
        if (!current) throw new StateError("STATE_CORRUPT", "missing parent agent");
      }
    }
    const rootId = this.getAgents().find((agent) => agent.parentAgentId === null)?.agentId;
    for (const message of this.messages.values()) {
      const peer = message.peer;
      if (!peer) {
        if (!this.agents.has(message.fromAgentId) || !this.agents.has(message.toAgentId)) throw new StateError("STATE_CORRUPT", "missing message endpoint");
        continue;
      }
      // A cross-root message has exactly one local endpoint, and it is the tree root. The other
      // endpoint is the peer: outside the tree and exactly the recorded peer identity.
      const localId = peer.direction === "outbound" ? message.fromAgentId : message.toAgentId;
      const remoteId = peer.direction === "outbound" ? message.toAgentId : message.fromAgentId;
      if (rootId === undefined || localId !== rootId || remoteId !== peer.agentId || remoteId === rootId || this.agents.has(remoteId)) throw new StateError("STATE_CORRUPT", "invalid peer message endpoint");
    }
    const kept = new Set<string>();
    for (const agent of this.agents.values()) {
      if (liveAgentIds?.has(agent.agentId) && agent.state === "open" && agent.parentAgentId !== null) { kept.add(agent.agentId); continue; }
      if (live?.unconfirmedAgentIds?.has(agent.agentId) && agent.parentAgentId !== null) { agent.state = "unknown"; agent.stopReason = "unknown"; }
      if (["starting", "open", "closing"].includes(agent.state)) { agent.state = "stopped"; agent.stopReason = "unknown"; }
      agent.activity = agent.state === "unknown" ? "unknown" : "idle";
      agent.activitySince = undefined;
      agent.currentTool = undefined;
    }
    for (const message of this.messages.values()) if (message.status === "accepted" && !kept.has(message.toAgentId) && !live?.messageIds?.has(message.messageId)) message.status = "unknown";
    this.notifyObservers();
    return { ...this.diagnostics };
  }

  getDiagnostics(): RestoreDiagnostics { return { ...this.diagnostics }; }
  getAgent(agentId: string): AgentRecord | undefined { const agent = this.agents.get(agentId); return agent ? clone(agent) : undefined; }
  getAgents(parentAgentId?: string | null): AgentRecord[] {
    return [...this.agents.values()].filter((agent) => parentAgentId === undefined || agent.parentAgentId === parentAgentId).map(clone);
  }
  getMessage(messageId: string): MessageRecord | undefined { const message = this.messages.get(messageId); return message ? clone(message) : undefined; }
  getMessages(agentId?: string, page?: { offset: number; limit: number }): MessageRecord[] {
    const messages = [...this.messages.values()].filter((message) => agentId === undefined || message.fromAgentId === agentId || message.toAgentId === agentId);
    return (page ? messages.slice(page.offset, page.offset + page.limit) : messages).map(clone);
  }
  /** Count message metadata without cloning bodies for every live TUI redraw. */
  countMessages(agentId?: string, status?: MessageRecord["status"]): number {
    let count = 0;
    for (const message of this.messages.values()) if ((agentId === undefined || message.fromAgentId === agentId || message.toAgentId === agentId) && (status === undefined || message.status === status)) count++;
    return count;
  }
  /** Messages addressed to this agent, unlike countMessages which counts both directions. */
  countInbound(agentId: string, status?: MessageRecord["status"]): number {
    let count = 0;
    for (const message of this.messages.values()) if (message.toAgentId === agentId && (status === undefined || message.status === status)) count++;
    return count;
  }

  /** Parent appears only as metadata; it never authorizes reading ancestor conversation. */
  listAgents(callerId: string, options: { limit?: number; page?: number; order?: "newest" | "oldest"; recursive?: boolean; states?: readonly string[]; excludeStates?: readonly string[] } = {}) {
    const self = this.requireAgent(callerId);
    const parent = self.parentAgentId ? this.requireAgent(self.parentAgentId) : undefined;
    // Include and exclude filters shrink the candidate set before paging, so pages are never left short.
    const states = options.states === undefined ? undefined : new Set(agentQueryStates(options.states));
    const excludeStates = options.excludeStates === undefined ? undefined : new Set(agentQueryStates(options.excludeStates));
    const candidates = this.getAgents().filter((agent) =>
      (agent.parentAgentId === callerId || (options.recursive && this.isAncestor(callerId, agent.agentId))) &&
      (states === undefined || states.has(agent.state)) &&
      !(excludeStates?.has(agent.state) ?? false));
    const limit = agentQueryLimit(options);
    if (options.page !== undefined && (!Number.isInteger(options.page) || options.page < 1)) throw new StateError("QUERY_PAGE_INVALID", "page must be a positive integer");
    if (options.order !== undefined && options.order !== "newest" && options.order !== "oldest") throw new StateError("QUERY_ORDER_INVALID", "order must be newest or oldest");
    // Creation time is the list's natural order; newest first aligns with agent_read's default.
    candidates.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    const sequence = options.order === "oldest" ? candidates : candidates.slice().reverse();
    const start = ((options.page ?? 1) - 1) * limit;
    const agents = sequence.slice(start, start + limit).map((agent) => ({ ...this.agentSummary(agent), relation: agent.parentAgentId === callerId ? "child" as const : "descendant" as const }));
    return {
      self: { ...this.agentSummary(self), relation: "self" as const },
      parent: parent ? { ...this.agentSummary(parent), relation: "parent" as const } : null,
      agents, hasMore: start + limit < sequence.length, total: sequence.length,
    };
  }

  agentSummary(agent: AgentRecord) {
    return { agentId: agent.agentId, name: agent.name, parentAgentId: agent.parentAgentId, state: agent.state, activity: agent.activity, ...(agent.profile ? { profile: agent.profile.name } : {}) };
  }
  agentStatus(agentId: string, options: { detail: true }): { agent: AgentRecord; messageCount: number; pendingInbound: number };
  agentStatus(agentId: string, options?: { detail?: boolean }): { agent: Omit<AgentRecord, "profile"> & { profile?: string }; messageCount: number; pendingInbound: number };
  agentStatus(agentId: string, options: { detail?: boolean } = {}) {
    const agent = this.requireAgent(agentId);
    return {
      agent: options.detail ? agent : boundedAgent(agent),
      messageCount: this.countMessages(agentId),
      // Messages addressed TO this agent that it has not read yet; a non-zero value
      // behind a busy agent means input is waiting, not lost.
      pendingInbound: this.countInbound(agentId, "accepted"),
    };
  }

  registerRoot(input: Omit<AgentCreateInput, "parentAgentId"> & { agentId: string }): AgentRecord {
    this.ensureWritable();
    if (this.agents.has(input.agentId)) return this.markStarted(input.agentId, { sessionFile: input.childSessionFile, observedAt: this.clock.now() });
    return this.createRecord({ ...input, parentAgentId: null }, "open");
  }
  createAgent(input: AgentCreateInput): AgentRecord {
    this.ensureWritable();
    if (!input.parentAgentId) throw new StateError("PARENT_REQUIRED", "use registerRoot for the root");
    this.assertOpenChain(input.parentAgentId);
    return this.createRecord(input, "starting");
  }
  private createRecord(input: AgentCreateInput, state: AgentRecord["state"]): AgentRecord {
    const now = this.clock.now();
    const agent = decodeAgentRecord({ ...input, name: input.name?.trim(), agentId: input.agentId ?? this.ids.next("agent"), rootSessionId: this.port.rootSessionId, state, activity: "idle", activitySince: now, createdAt: now, updatedAt: now }, 2);
    if (!agent) throw new StateError("AGENT_INPUT_INVALID", "name, cwd, session path, model and thinking must be valid");
    if (this.agents.has(agent.agentId)) throw new StateError("DUPLICATE_AGENT", agent.agentId);
    this.write("agent", agent); this.agents.set(agent.agentId, clone(agent)); this.notifyObservers(); return clone(agent);
  }

  /** Validation shared by tree and peer sends: expectation fields and the reply correlation. */
  private checkSendExpectations(input: Pick<SendInput, "fromAgentId" | "toAgentId" | "expectsReply" | "replyWithinMs" | "replyToMessageId">): { expectsReply: boolean; replyTarget?: MessageRecord } {
    if (input.expectsReply !== undefined && typeof input.expectsReply !== "boolean") throw new StateError("MESSAGE_EXPECTATION_INVALID", "expectsReply must be a boolean");
    if (input.replyWithinMs !== undefined && (!Number.isInteger(input.replyWithinMs) || input.replyWithinMs < REPLY_WITHIN_MIN_MS || input.replyWithinMs > REPLY_WITHIN_MAX_MS)) throw new StateError("WATCHDOG_BUDGET_INVALID", `replyWithinMs must be an integer in ${REPLY_WITHIN_MIN_MS}..${REPLY_WITHIN_MAX_MS} ms`);
    const expectsReply = input.expectsReply ?? input.replyWithinMs !== undefined;
    if (!expectsReply && input.replyWithinMs !== undefined) throw new StateError("WATCHDOG_EXPECTATION_REQUIRED", "replyWithinMs requires expectsReply=true");
    let replyTarget: MessageRecord | undefined;
    if (input.replyToMessageId !== undefined) {
      replyTarget = this.messages.get(input.replyToMessageId);
      if (!replyTarget) {
        throw new StateError("REPLY_TARGET_NOT_FOUND", `replyToMessageId ${JSON.stringify(input.replyToMessageId)} does not identify any message. To send an ordinary message instead, omit replyToMessageId or pass a blank string (\"\", \" \").`);
      }
      if (replyTarget.fromAgentId !== input.toAgentId || replyTarget.toAgentId !== input.fromAgentId) {
        throw new StateError("REPLY_TARGET_DIRECTION", `replyToMessageId ${JSON.stringify(input.replyToMessageId)} must identify a message sent by the recipient (${input.toAgentId}) to you (${input.fromAgentId}); got ${replyTarget.fromAgentId} → ${replyTarget.toAgentId}. To send an ordinary message instead, omit replyToMessageId or pass a blank string.`);
      }
      if (!replyTarget.expectsReply) {
        throw new StateError("REPLY_TARGET_NOT_EXPECTED", `replyToMessageId ${JSON.stringify(input.replyToMessageId)} identifies a message that did not set expectsReply=true. To send an ordinary message instead, omit replyToMessageId or pass a blank string.`);
      }
    }
    return { expectsReply, ...(replyTarget ? { replyTarget } : {}) };
  }

  /**
   * Decode, de-duplicate and append one accepted message; the caller has already authorized it. The fields are
   * listed explicitly and never spread from a caller-supplied object: a frame from an authenticated child may
   * carry unknown fields, and none of them may reach the record (peer, createdAt, status, readAt, ...).
   */
  private appendAcceptedMessage(input: { messageId?: string; fromAgentId: string; toAgentId: string; text: string; delivery?: MessageRecord["delivery"]; createdAt?: string; expectsReply: boolean; replyToMessageId?: string; replyWithinMs?: number; peer?: MessagePeer }): MessageRecord {
    const now = this.clock.now();
    const createdAt = input.createdAt ?? now;
    const replyWithinMs = input.expectsReply ? (input.replyWithinMs ?? DEFAULT_REPLY_WITHIN_MS) : undefined;
    const message = decodeMessageRecord({
      messageId: input.messageId ?? this.ids.next("message"), fromAgentId: input.fromAgentId, toAgentId: input.toAgentId, text: input.text,
      delivery: input.delivery ?? "followUp", status: "accepted", createdAt, updatedAt: now,
      expectsReply: input.expectsReply,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.expectsReply ? { replyWithinMs, replyDueAt: new Date(Date.parse(createdAt) + replyWithinMs!).toISOString() } : {}),
      ...(input.peer ? { peer: input.peer } : {}),
    }, 2);
    if (!message) throw new StateError("MESSAGE_INPUT_INVALID", "text must be 1..65536 bytes and delivery steer or followUp");
    if (this.messages.has(message.messageId)) throw new StateError("DUPLICATE_MESSAGE", message.messageId);
    this.write("message", message); this.messages.set(message.messageId, clone(message)); this.notifyObservers(); return clone(message);
  }

  acceptMessage(input: SendInput): MessageRecord {
    this.ensureWritable();
    this.requireAgent(input.fromAgentId); this.requireAgent(input.toAgentId);
    if (input.fromAgentId !== input.toAgentId && !this.isAncestor(input.fromAgentId, input.toAgentId) && !this.isAncestor(input.toAgentId, input.fromAgentId)) throw new StateError("MESSAGE_FORBIDDEN", "messages require an ancestor/descendant relationship");
    this.assertOpenChain(input.fromAgentId); this.assertOpenChain(input.toAgentId);
    const { expectsReply } = this.checkSendExpectations(input);
    return this.appendAcceptedMessage({
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      fromAgentId: input.fromAgentId, toAgentId: input.toAgentId, text: input.text,
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
      expectsReply,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.replyWithinMs === undefined ? {} : { replyWithinMs: input.replyWithinMs }),
    });
  }

  /** The tree root: the only Agent that may exchange messages with a peer root. */
  private requireLocalRoot(agentId: string): AgentRecord {
    const agent = this.requireAgent(agentId);
    if (agent.parentAgentId !== null) throw new StateError("PEER_FORBIDDEN", "only the tree root may exchange peer messages");
    return agent;
  }

  /** The local root sends to a peer root. Authorizes only the root; tree relationships do not apply. */
  acceptPeerOutbound(input: PeerOutboundInput): MessageRecord {
    this.ensureWritable();
    this.requireLocalRoot(input.fromAgentId);
    this.assertOpenChain(input.fromAgentId);
    const peerId = input.peer.agentId;
    if (this.agents.has(peerId)) throw new StateError("PEER_FORBIDDEN", "peer identity must be outside the tree");
    const peer = decodeMessagePeer({ ...input.peer, direction: "outbound" });
    if (!peer) throw new StateError("PEER_INVALID", "peer identity, socket key, name and cwd must be valid");
    const { expectsReply } = this.checkSendExpectations({ ...input, toAgentId: peerId });
    return this.appendAcceptedMessage({
      ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
      fromAgentId: input.fromAgentId, toAgentId: peerId, text: input.text,
      ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
      expectsReply,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.replyWithinMs === undefined ? {} : { replyWithinMs: input.replyWithinMs }),
      peer,
    });
  }

  /**
   * A peer root's message arrives. The wire carries only immutable sender input; every local
   * field (status, readAt, direction) is produced here. A repeat of the same message is
   * idempotent and returns the existing record; any other reuse of an ID is a conflict and
   * never reveals the other record. `inferredRead` is set when this message is a correlated
   * reply to a peer request whose read acknowledgement was lost.
   */
  acceptPeerInbound(input: PeerInboundInput): { message: MessageRecord; duplicate: boolean; inferredRead?: MessageRecord } {
    this.ensureWritable();
    this.requireLocalRoot(input.toAgentId);
    if (this.agents.has(input.fromAgentId)) throw new StateError("PEER_FORBIDDEN", "peer identity must be outside the tree");
    if (!isCanonicalIsoTimestamp(input.createdAt)) throw new StateError("MESSAGE_INPUT_INVALID", "createdAt must be a canonical ISO timestamp");
    // Identifiers are copied verbatim into the model-visible envelope, so one carrying a line break could forge its structure.
    for (const value of [input.messageId, input.fromAgentId, input.toAgentId, input.replyToMessageId]) {
      if (value !== undefined && ENVELOPE_UNSAFE_PATTERN.test(value)) throw new StateError("PEER_INVALID", "identifiers must not contain control characters or line breaks");
    }
    const peer = decodeMessagePeer({
      agentId: input.fromAgentId, rootSessionId: input.fromRootSessionId, direction: "inbound",
      ...(cleanPeerText(input.fromName, PEER_NAME_MAX) ? { name: cleanPeerText(input.fromName, PEER_NAME_MAX) } : {}),
      ...(cleanPeerText(input.fromCwd, PEER_CWD_MAX) ? { cwd: cleanPeerText(input.fromCwd, PEER_CWD_MAX) } : {}),
    });
    if (!peer) throw new StateError("PEER_INVALID", "peer identity, socket key, name and cwd must be valid");
    const existing = this.messages.get(input.messageId);
    if (existing) {
      // The stored record is normalized (an omitted budget becomes the default), so compare against the same
      // normalization of the incoming frame, never the raw frame against the stored value.
      const budget = input.expectsReply ? (input.replyWithinMs ?? DEFAULT_REPLY_WITHIN_MS) : undefined;
      const same = existing.peer?.direction === "inbound" && existing.peer.agentId === peer.agentId && existing.peer.rootSessionId === peer.rootSessionId &&
        existing.peer.name === peer.name && existing.peer.cwd === peer.cwd &&
        existing.fromAgentId === input.fromAgentId && existing.toAgentId === input.toAgentId && existing.text === input.text && existing.delivery === input.delivery &&
        existing.createdAt === input.createdAt && existing.expectsReply === input.expectsReply && existing.replyWithinMs === budget && existing.replyToMessageId === input.replyToMessageId;
      if (!same) throw new StateError("PEER_MESSAGE_ID_CONFLICT", "messageId is already in use");
      return { message: clone(existing), duplicate: true };
    }
    const { expectsReply, replyTarget } = this.checkSendExpectations(input);
    const message = this.appendAcceptedMessage({
      messageId: input.messageId, fromAgentId: input.fromAgentId, toAgentId: input.toAgentId, text: input.text, delivery: input.delivery,
      createdAt: input.createdAt, expectsReply, peer,
      ...(input.replyToMessageId === undefined ? {} : { replyToMessageId: input.replyToMessageId }),
      ...(input.replyWithinMs === undefined ? {} : { replyWithinMs: input.replyWithinMs }),
    });
    // A reply can only name a request whose messageId its author read, so it is read evidence when the
    // acknowledgement was lost. Only a peer request still unread, from this exact peer, qualifies.
    let inferredRead: MessageRecord | undefined;
    if (replyTarget?.peer?.direction === "outbound" && replyTarget.peer.agentId === peer.agentId && !replyTarget.readAt && replyTarget.status !== "dropped" && replyTarget.status !== "failed") {
      inferredRead = this.markMessageDelivery(replyTarget.messageId, "delivered", undefined, input.createdAt);
    }
    return { message, duplicate: false, ...(inferredRead ? { inferredRead } : {}) };
  }

  markMessageDelivery(messageId: string, status: MessageRecord["status"], error?: string, readAt?: string): MessageRecord {
    const message = this.messages.get(messageId);
    if (!message) throw new StateError("MESSAGE_NOT_FOUND", messageId);
    // A read is authoritative while a message remains live; lifecycle terminal outcomes
    // cannot be resurrected by a late event from a closing or exited reader.
    if (message.status === "delivered") return clone(message);
    if (message.status === "dropped" || message.status === "failed") return clone(message);
    const updated = { ...message, status, error, updatedAt: this.clock.now(), ...(status === "delivered" && !message.readAt ? { readAt: readAt ?? this.clock.now() } : {}) };
    this.write("message", updated); this.messages.set(messageId, clone(updated)); this.notifyObservers(); return clone(updated);
  }

  /** A correlated reply at-or-after readAt discharged the reply expectation. */
  markMessageDone(messageId: string, doneAt: string): MessageRecord {
    const message = this.messages.get(messageId);
    if (!message) throw new StateError("MESSAGE_NOT_FOUND", messageId);
    if (message.doneAt || message.completionCancelledAt) return clone(message);
    const updated = { ...message, doneAt, updatedAt: this.clock.now() };
    this.write("message", updated); this.messages.set(messageId, clone(updated)); this.notifyObservers(); return clone(updated);
  }

  /** An explicit close cancels only the sender-owned completion expectation. */
  markMessageCompletionCancelled(messageId: string, cancelledAt: string): MessageRecord {
    const message = this.messages.get(messageId);
    if (!message) throw new StateError("MESSAGE_NOT_FOUND", messageId);
    if (message.doneAt || message.completionCancelledAt) return clone(message);
    const updated = { ...message, completionCancelledAt: cancelledAt, updatedAt: this.clock.now() };
    this.write("message", updated); this.messages.set(messageId, clone(updated)); this.notifyObservers(); return clone(updated);
  }

  markReplyAlerted(messageId: string, observedAt: string, nextReplyDueAt?: string): MessageRecord {
    const message = this.messages.get(messageId);
    if (!message) throw new StateError("MESSAGE_NOT_FOUND", messageId);
    const next = nextReplyDueAt ?? new Date(Date.parse(observedAt) + (message.replyWithinMs ?? 0)).toISOString();
    if (!validText(next)) throw new StateError("WATCHDOG_DEADLINE_INVALID", "next reply due time must be a non-empty timestamp");
    const updated = {
      ...message,
      replyDueAt: next,
      replyAlertedAt: observedAt,
      replyAlertCount: (message.replyAlertCount ?? (message.replyAlertedAt ? 1 : 0)) + 1,
      updatedAt: this.clock.now(),
    };
    this.write("message", updated); this.messages.set(messageId, clone(updated)); this.notifyObservers(); return clone(updated);
  }

  /** Advance `replyDueAt` without recording an alert — used when the recipient is unreachable. */
  markReplyRenewed(messageId: string, observedAt: string, nextReplyDueAt?: string): MessageRecord {
    const message = this.messages.get(messageId);
    if (!message) throw new StateError("MESSAGE_NOT_FOUND", messageId);
    const next = nextReplyDueAt ?? new Date(Date.parse(observedAt) + (message.replyWithinMs ?? 0)).toISOString();
    if (!validText(next)) throw new StateError("WATCHDOG_DEADLINE_INVALID", "next reply due time must be a non-empty timestamp");
    const updated = { ...message, replyDueAt: next, updatedAt: this.clock.now() };
    this.write("message", updated); this.messages.set(messageId, clone(updated)); this.notifyObservers(); return clone(updated);
  }

  markStarted(agentId: string, observation: RuntimeObservation): AgentRecord {
    const patch: Partial<AgentRecord> = { state: "open", activity: "idle", stopReason: undefined, lastObservation: observation, closedAt: undefined };
    // Pi may clamp a requested thinking level to what the selected model supports.
    // Persist the observed value so future respawns use the normalized configuration.
    if (observation.model) patch.model = observation.model;
    if (observation.thinkingLevel !== undefined) patch.thinkingLevel = observation.thinkingLevel;
    return this.updateAgent(agentId, patch);
  }
  /** Persist a validated model/thinking configuration without waking the Agent. */
  configureAgent(agentId: string, input: AgentConfigureInput, observation?: RuntimeObservation): AgentRecord {
    this.ensureWritable();
    if (input.model === undefined && input.thinkingLevel === undefined) throw new StateError("CONFIG_EMPTY", "model or thinkingLevel is required");
    if (input.model !== undefined && (!objectRecord(input.model) || !validText(input.model.provider, 256) || !validText(input.model.id, 256))) {
      throw new StateError("MODEL_INVALID", "model must contain provider and id");
    }
    if (input.thinkingLevel !== undefined && !AGENT_THINKING_LEVELS.includes(input.thinkingLevel)) {
      throw new StateError("THINKING_LEVEL_INVALID", `thinkingLevel must be one of ${AGENT_THINKING_LEVELS.join(",")}`);
    }
    return this.updateAgent(agentId, {
      ...(input.model === undefined ? {} : { model: { provider: input.model.provider, id: input.model.id } }),
      ...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
      ...(observation === undefined ? {} : { lastObservation: observation }),
    });
  }
  markActivity(agentId: string, activity: AgentActivity, observation?: RuntimeObservation, toolName?: string): AgentRecord {
    const agent = this.requireAgent(agentId);
    if (agent.state !== "open") return agent;
    const currentTool = activity === "tool" && typeof toolName === "string" ? boundedText(toolName, 128, "tool") : undefined;
    return this.updateAgent(agentId, { activity, currentTool, lastObservation: observation ?? agent.lastObservation });
  }
  markStopped(agentId: string, reason: StopReason, observation?: RuntimeObservation): AgentRecord {
    return this.updateAgent(agentId, { state: "stopped", activity: "idle", stopReason: reason, lastObservation: observation });
  }
  markTurnError(agentId: string, error: string, observation?: RuntimeObservation): AgentRecord {
    if (!validText(error)) throw new StateError("TURN_ERROR_INVALID", "turn error reason exceeds the persisted limit");
    return this.updateAgent(agentId, { activity: "idle", lastTurnError: { error, observedAt: this.clock.now() }, lastObservation: observation ?? this.requireAgent(agentId).lastObservation });
  }
  markRuntimeFault(agentId: string, fault: RuntimeFault, observation?: RuntimeObservation): AgentRecord {
    const decoded = decodeAgentRecord({ ...this.requireAgent(agentId), lastRuntimeFault: fault }, 2);
    if (!decoded) throw new StateError("RUNTIME_FAULT_INVALID", "runtime fault exceeds the persisted limit");
    return this.updateAgent(agentId, { lastRuntimeFault: decoded.lastRuntimeFault, lastObservation: observation ?? this.requireAgent(agentId).lastObservation });
  }
  markCloseUnconfirmed(agentId: string, observation?: RuntimeObservation): AgentRecord {
    return this.updateAgent(agentId, { state: "unknown", activity: "unknown", stopReason: "unknown", lastObservation: observation });
  }
  markClosed(agentId: string, observation?: RuntimeObservation): AgentRecord {
    return this.updateAgent(agentId, { state: "closed", activity: "idle", stopReason: "close", closedAt: this.clock.now(), lastObservation: observation });
  }
  reopenAgent(agentId: string): AgentRecord {
    const agent = this.requireAgent(agentId);
    if (agent.parentAgentId) this.assertOpenChain(agent.parentAgentId);
    if (agent.state === "unknown") throw new StateError("STOP_NOT_CONFIRMED", agentId);
    if (agent.state === "closing") throw new StateError("AGENT_CLOSED", "close is still in progress");
    if (agent.state !== "closed") return agent;
    return this.updateAgent(agentId, { state: "stopped", activity: "idle", stopReason: "normal", closedAt: undefined });
  }
  beginClose(agentId: string): AgentRecord[] { return this.descendants(agentId).map((agent) => this.updateAgent(agent.agentId, { state: "closing" })); }

  /** Post-order subtree, including the target, for per-process exit confirmation. */
  descendants(agentId: string): AgentRecord[] {
    const agent = this.requireAgent(agentId);
    return [...this.getAgents(agentId).flatMap((child) => this.descendants(child.agentId)), agent];
  }
  isAncestor(ancestorId: string, childId: string): boolean {
    let current = this.agents.get(childId);
    while (current?.parentAgentId) {
      if (current.parentAgentId === ancestorId) return true;
      current = this.agents.get(current.parentAgentId);
    }
    return false;
  }
  assertOpenChain(agentId: string): void {
    let agent = this.requireAgent(agentId);
    while (true) {
      if (agent.state === "unknown") throw new StateError("STOP_NOT_CONFIRMED", agent.agentId);
      if (agent.state === "closed" || agent.state === "closing") throw new StateError("AGENT_CLOSED", agent.agentId);
      if (!agent.parentAgentId) return;
      agent = this.requireAgent(agent.parentAgentId);
    }
  }
  assertWritable(): void { this.ensureWritable(); }
  private ensureWritable(): void {
    const status = this.port.persistenceStatus();
    if (!status.ready) throw new StateError("PERSISTENCE_UNAVAILABLE", status.reason);
  }
  private write<T>(recordType: StateEnvelope<T>["recordType"], data: T): void {
    this.ensureWritable();
    const sequence = this.sequence + 1;
    const result = this.port.append(recordType, data, sequence);
    if (!result.accepted) throw new StateError("NATIVE_APPEND_REJECTED", recordType);
    this.sequence = sequence;
  }
  private requireAgent(agentId: string): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new StateError("AGENT_NOT_FOUND", agentId);
    return clone(agent);
  }
  private updateAgent(agentId: string, patch: Partial<AgentRecord>): AgentRecord {
    const previous = this.requireAgent(agentId);
    const updated = { ...previous, ...patch, updatedAt: this.clock.now() };
    if (updated.state !== previous.state || updated.activity !== previous.activity || updated.currentTool !== previous.currentTool) updated.activitySince = updated.updatedAt;
    if (updated.state !== "open" || updated.activity !== "tool") updated.currentTool = undefined;
    if (updated.state !== "open" || updated.activity !== previous.activity) this.publicText.delete(agentId);
    this.write("agent", updated); this.agents.set(agentId, clone(updated)); this.notifyObservers(); return clone(updated);
  }
}
