import { randomIds, systemClock } from "./ids.ts";
import { StateCore, StateError, type LiveRestore } from "./state.ts";
import { MessageDeadlineWatchdog, systemDeadlineScheduler, type DeadlineScheduler } from "./watchdog.ts";
import type {
  AgentConfigureInput, AgentCreateInput, AgentRecord, AgentRuntime, Clock, IdFactory, MessageRecord,
  OutcomeReceipt, ReadState, RecipientSnapshot, RuntimeFactory, RuntimeFaultReceipt, RuntimeLifecycleEvent, RuntimeObservation, SendInput, SendResult, NativeStatePort, WatchdogAlertReceipt,
} from "./types.ts";
import { BUSY_ACTIVITIES, READ_CONFIRM_TIMEOUT_MS, boundedText, RUNTIME_FAULT_MESSAGE_MAX } from "./types.ts";
import type { AgentActivity, AgentRuntimeHandoff, MessagePeer } from "./types.ts";

/** One child to take over; see AgentManager.adoptTree. */
export interface AdoptionEntry {
  agentId: string;
  /** Reattach the transport runtime; omitted when the process can only be ended. */
  attach?: (runtime: AgentRuntime, agent: AgentRecord) => Promise<RuntimeObservation>;
  /** Owner registered when no transport runtime can be used; its close ends the process and confirms it. */
  fallback: () => AgentRuntime;
}
import { PeerTransportError } from "../peer/protocol.ts";
import type { PeerAckFrame, PeerDeliveredFrame, PeerDroppedFrame, PeerMessageFrame, PeerRequestFrame, PeerResumedFrame } from "../peer/protocol.ts";
import { PEER_RECEIPT_RETRY_MS, type PeerEndpoint } from "../peer/endpoint.ts";

function formatUnexpectedExitMessage(event: Extract<RuntimeLifecycleEvent, { type: "exit" }>): string {
  const base = "Agent runtime exited without a confirmed close";
  const diagnostics = event.diagnostics;
  if (!diagnostics) return base;
  const detail = ` (code=${diagnostics.code ?? "null"} signal=${diagnostics.signal ?? "null"})`;
  return boundedText(`${base}${detail}`, RUNTIME_FAULT_MESSAGE_MAX, base);
}

/** Synchronous state transitions never hold a global lock across native runtime I/O. */
export class AgentManager {
  readonly state: StateCore;
  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly starts = new Map<string, Promise<RuntimeObservation>>();
  private readonly stops = new Map<string, Promise<void>>();
  /** Serializes configuration, startup, and close transitions for each Agent. */
  private readonly agentOperations = new Map<string, Promise<void>>();
  private readonly interrupts = new Set<string>();
  private lifecycleFailure?: Error;
  private readonly deadlines: MessageDeadlineWatchdog;
  private peer?: PeerEndpoint;
  /** One per in-flight peer send: registered before the frame leaves, so a read acknowledgement that beats the ack is kept. */
  private readonly peerReadWaiters = new Map<string, { promise: Promise<string>; resolve: (readAt: string) => void }>();
  private readonly peerReceipts = new Set<Promise<void>>();
  private readonly peerReceiptTimers = new Set<ReturnType<typeof setTimeout>>();
  /** MessageIds currently inside an async isOnline probe — prevents double-renewal when
   *  deadlines.restore re-arms an expired replyDueAt while the probe is still in flight. */
  private readonly replyDueInFlight = new Set<string>();
  private peerDisposed = false;
  /** Set by shutdownTree: no process may start any more. */
  private shuttingDown = false;

  assertHealthy(): void { if (this.lifecycleFailure) throw this.lifecycleFailure; }
  private recordLifecycleFailure(error: unknown): void {
    this.lifecycleFailure ??= new StateError("LIFECYCLE_PERSISTENCE_FAILED", String(error));
  }
  constructor(port: NativeStatePort, private readonly runtimeFactory: RuntimeFactory, ids: IdFactory = randomIds, private readonly clock: Clock = systemClock, scheduler: DeadlineScheduler = systemDeadlineScheduler, options: { live?: LiveRestore } = {}) {
    this.state = new StateCore(port, ids, clock, options.live);
    this.deadlines = new MessageDeadlineWatchdog(scheduler, (messageId) => this.onReplyDue(messageId));
  }
  registerRoot(input: Omit<AgentCreateInput, "parentAgentId"> & { agentId: string }): AgentRecord { return this.state.registerRoot(input); }
  setRuntime(agentId: string, runtime: AgentRuntime): void {
    this.runtimes.set(agentId, runtime);
    runtime.onLifecycleEvent((event) => {
      if (this.runtimes.get(agentId) !== runtime) return;
      try { this.handleRuntimeEvent(agentId, event); } catch (error) { this.recordLifecycleFailure(error); }
    });
    // Restore on every registration: arm() is idempotent, and an expired bound whose
    // sender had no runtime stays unalerted — re-arming lets a later-registered sender
    // still receive it.
    this.deadlines.restore(this.state.getMessages());
  }

  /** Release armed deadline timers; the next manager over the same port re-arms them. */
  dispose(): void {
    this.deadlines.dispose();
    this.peerDisposed = true;
    for (const timer of this.peerReceiptTimers) clearTimeout(timer);
    this.peerReceiptTimers.clear();
  }

  /** Attach the network side of peer messaging; without it every peer path is unavailable. */
  setPeerEndpoint(endpoint: PeerEndpoint | undefined): void { this.peer = endpoint; }

  /** Wait (bounded) for in-flight peer receipts, e.g. dropped notices during shutdown. */
  async flushPeerReceipts(timeoutMs: number): Promise<void> {
    if (!this.peerReceipts.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.peerReceipts]), new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
  }

  async create(input: AgentCreateInput): Promise<{ agent: AgentRecord; observation: RuntimeObservation }> {
    this.assertHealthy();
    if (this.shuttingDown) throw new StateError("ROOT_SHUTTING_DOWN", "the tree is stopping");
    const agent = this.state.createAgent(input);
    try { await this.wakeChain(agent.agentId); }
    catch (error) {
      // A shutdown that began meanwhile stopped an ancestor first: the new child never started.
      if (this.shuttingDown && this.state.getAgent(agent.agentId)?.state === "starting" && !this.runtimes.has(agent.agentId)) this.state.markStopped(agent.agentId, "parent_exit");
      throw error;
    }
    return { agent: this.requireAgent(agent.agentId), observation: this.requireAgent(agent.agentId).lastObservation! };
  }

  async send(input: SendInput): Promise<SendResult> {
    this.assertHealthy();
    if (this.interrupts.has(input.toAgentId)) throw new StateError("AGENT_INTERRUPTING", input.toAgentId);
    const message = this.state.acceptMessage(input);
    this.deadlines.arm(message);
    // Only an explicit correlated reply completes a request. Progress or other
    // ordinary messages deliberately leave the request watchdog armed.
    if (message.replyToMessageId) this.completeReply(message);
    return this.deliver(message);
  }

  /** Configure only a strict descendant; self and every non-descendant are forbidden. */
  async configure(callerId: string, targetId: string, input: AgentConfigureInput): Promise<{ agent: AgentRecord; observation: RuntimeObservation }> {
    this.assertHealthy();
    if (callerId === targetId || !this.state.isAncestor(callerId, targetId)) throw new StateError("ACTION_FORBIDDEN", "target must be a strict descendant");
    this.state.assertWritable();
    return this.withAgentOperation(targetId, async () => {
      // Re-check after waiting: persistence and lifecycle state may have changed while
      // another startup/configuration operation owned this Agent.
      this.state.assertWritable();
      const target = this.requireAgent(targetId);
      if (target.state === "starting") throw new StateError("AGENT_STARTING", targetId);
      if (target.state === "closed" || target.state === "closing") throw new StateError("AGENT_CLOSED", targetId);
      if (target.state === "unknown") throw new StateError("STOP_NOT_CONFIRMED", targetId);
      if (target.state === "open") {
        const runtime = this.runtimes.get(targetId);
        if (!runtime?.configure) throw new StateError("RUNTIME_CONFIG_UNSUPPORTED", targetId);
        const observation = await runtime.configure(target, input);
        const current = this.requireAgent(targetId);
        if (current.state === "closed" || current.state === "closing") throw new StateError("AGENT_CLOSED", targetId);
        if (current.state === "unknown") throw new StateError("STOP_NOT_CONFIRMED", targetId);
        if (current.state !== "open" || this.runtimes.get(targetId) !== runtime) throw new StateError("CONFIG_STATE_CHANGED", targetId);
        const actual: AgentConfigureInput = {};
        if (observation.model) actual.model = observation.model;
        else if (input.model) actual.model = input.model;
        if (observation.thinkingLevel !== undefined) actual.thinkingLevel = observation.thinkingLevel;
        else if (input.thinkingLevel !== undefined) actual.thinkingLevel = input.thinkingLevel;
        try {
          const agent = this.state.configureAgent(targetId, actual, observation);
          return { agent, observation };
        } catch (error) {
          this.recordLifecycleFailure(error);
          throw new StateError("CONFIG_PERSISTENCE_FAILED", String(error));
        }
      }
      if (target.state !== "stopped") throw new StateError("CONFIG_STATE_INVALID", `${targetId}: ${target.state}`);
      const agent = this.state.configureAgent(targetId, input);
      const previous = agent.lastObservation;
      return {
        agent,
        observation: {
          ...(previous ?? {}),
          sessionFile: previous?.sessionFile ?? agent.childSessionFile,
          model: agent.model,
          thinkingLevel: agent.thinkingLevel,
          observedAt: agent.updatedAt,
        },
      };
    });
  }
  private async deliver(message: MessageRecord): Promise<SendResult> {
    let result: { delivered: boolean; readConfirmed?: boolean; observation?: RuntimeObservation; error?: string };
    try {
      await this.wakeChain(message.toAgentId);
      this.state.assertOpenChain(message.toAgentId);
      const agent = this.requireAgent(message.toAgentId);
      result = await this.runtimeFor(agent).send(agent, message);
    } catch (error) { result = { delivered: false, error: String(error) }; }
    const rejected = result.error?.includes("AGENT_CLOSED") || result.error?.startsWith("target rejected");
    // Queued without a read acknowledgement stays accepted; only the delivered
    // lifecycle event upgrades it. Rejections and queue failures stay hard states.
    const status = !result.delivered ? (rejected ? "failed" : "unknown") : result.readConfirmed === false ? "accepted" : "delivered";
    const stored = status === "delivered"
      ? this.markDelivered(message.messageId, result.observation?.observedAt)
      : this.state.markMessageDelivery(message.messageId, status, result.error);
    if (stored.status === "failed" || stored.status === "dropped") this.deadlines.disarm(stored.messageId);
    return this.sendResult(stored);
  }

  /**
   * Explain why an accepted message has no read acknowledgement yet. A busy recipient
   * queues it behind the current turn, which can take arbitrarily long; an idle one
   * should have flushed it, so an overdue ack there is worth surfacing separately.
   */
  private readState(message: MessageRecord, peerActivity?: AgentActivity): ReadState {
    if (message.status === "delivered") return "read";
    if (message.status === "failed") return "rejected";
    if (message.status === "dropped") return "dropped";
    if (message.status !== "accepted") return "unknown";
    // A peer root is not an Agent record; its own ack says whether it was busy.
    const activity = message.peer ? peerActivity : this.state.getAgent(message.toAgentId)?.activity;
    return activity && BUSY_ACTIVITIES.includes(activity) ? "queued" : "unconfirmed";
  }

  private sendResult(stored: MessageRecord, peerActivity?: AgentActivity): SendResult {
    return {
      messageId: stored.messageId, fromAgentId: stored.fromAgentId, toAgentId: stored.toAgentId,
      delivery: stored.delivery, status: stored.status, readState: this.readState(stored, peerActivity), createdAt: stored.createdAt,
      ...(stored.error ? { error: stored.error } : {}),
      expectsReply: stored.expectsReply,
      ...(stored.replyToMessageId ? { replyToMessageId: stored.replyToMessageId } : {}),
      ...(stored.replyWithinMs !== undefined ? { replyWithinMs: stored.replyWithinMs } : {}),
      ...(stored.readAt ? { readAt: stored.readAt } : {}),
      ...(stored.peer ? { peer: { agentId: stored.peer.agentId, ...(stored.peer.name ? { name: stored.peer.name } : {}) } } : {}),
      ...(stored.status === "accepted" && !stored.peer ? this.recipientSnapshot(stored.fromAgentId, stored.toAgentId) : {}),
    };
  }

  /**
   * An unread send says what it waits behind, so a hung tool is visible without a status call.
   * Only an ancestor gets it — the same observer `agent_status` already allows — and only the
   * tool name: arguments such as a Bash command line stay behind `agent_status`/`agent_read`.
   * A child sending upward gets nothing, matching the compact parent view.
   */
  private recipientSnapshot(fromAgentId: string, toAgentId: string): { recipient?: RecipientSnapshot } {
    const agent = this.state.getAgent(toAgentId);
    if (!agent || !this.state.isAncestor(fromAgentId, toAgentId)) return {};
    const since = agent.activitySince ? Date.parse(agent.activitySince) : NaN;
    const forMs = Number.isFinite(since) ? Math.max(0, Date.parse(this.clock.now()) - since) : undefined;
    const toolName = agent.activity === "tool" ? agent.currentTool?.split(": ", 1)[0]?.trim() : undefined;
    return { recipient: {
      state: agent.state, activity: agent.activity,
      ...(toolName ? { toolName } : {}),
      ...(forMs !== undefined && Number.isFinite(forMs) ? { activityForMs: forMs } : {}),
    } };
  }

  /**
   * Interrupt pauses the current turn and nothing else. Queued inbound messages stay in
   * the native queue and are not dropped — but the agent does not consume them on its own
   * after the interrupt: it stays idle until the next message wakes it and drains the queue.
   * Closing or exiting the reader is what makes queued messages undeliverable, and those
   * paths still drop them.
   */
  async interrupt(callerId: string, agentId: string) {
    this.assertHealthy();
    this.state.assertOpenChain(agentId);
    if (this.interrupts.has(agentId)) throw new StateError("AGENT_INTERRUPTING", agentId);
    this.interrupts.add(agentId);
    try {
      await this.starts.get(agentId)?.catch(() => {});
      this.state.assertOpenChain(agentId);
      const runtime = this.runtimes.get(agentId);
      const result = runtime ? await runtime.abort(this.requireAgent(agentId)) : { accepted: true, observedAt: new Date().toISOString() };
      // A deliberate interrupt voids the caller's own time expectation — other senders'
      // bounds keep timing so they still get their own evidence if no reply comes.
      if (result.accepted) {
        for (const message of this.state.getMessages(agentId)) {
          if (message.toAgentId !== agentId || message.fromAgentId !== callerId || !message.expectsReply || message.doneAt) continue;
          this.deadlines.disarm(message.messageId);
        }
      }
      // A pending interrupt means the child is still draining its queue, so its own activity
      // events keep describing reality. Marking idle here would make readState call a
      // still-busy recipient "unconfirmed" and invite a resend.
      if (result.accepted && !result.error) this.state.markActivity(agentId, "idle");
      return { agent: this.requireAgent(agentId), ...result };
    } finally { this.interrupts.delete(agentId); }
  }

  async resume(agentId: string): Promise<AgentRecord> {
    this.assertHealthy();
    this.state.reopenAgent(agentId);
    await this.wakeChain(agentId);
    return this.requireAgent(agentId);
  }

  /** Close a descendant; an optional caller cancels only its own completion waits. */
  async close(agentId: string, callerId?: string): Promise<AgentRecord[]> {
    const pending = this.state.descendants(agentId);
    for (const agent of pending) if (agent.state === "unknown" && !this.runtimes.has(agent.agentId)) throw new StateError("CLOSE_NOT_CONFIRMED", agent.agentId);
    // Persistence failure must never prevent best-effort process teardown.
    const failures: unknown[] = [];
    let agents = pending;
    try { agents = this.state.beginClose(agentId); }
    catch (error) { failures.push(error); this.recordLifecycleFailure(error); }
    const unconfirmed: string[] = [];
    for (const agent of agents) {
      await this.starts.get(agent.agentId)?.catch(() => {});
      await this.withAgentOperation(agent.agentId, async () => {
        const current = this.requireAgent(agent.agentId);
        const runtime = this.runtimes.get(agent.agentId);
        let result;
        try { result = runtime ? await runtime.close(current) : { exited: true, observedAt: new Date().toISOString() }; }
        catch { result = { exited: false, observedAt: new Date().toISOString() }; }
        try {
          if (!result.exited) {
            this.state.markCloseUnconfirmed(agent.agentId, { ...current.lastObservation, observedAt: result.observedAt });
            unconfirmed.push(agent.agentId);
          } else {
            this.state.markClosed(agent.agentId, { ...current.lastObservation, observedAt: result.observedAt });
            if (callerId) this.cancelCompletionExpectations(callerId, agent.agentId, result.observedAt);
            this.dropUndeliveredInbound(agent.agentId, "reader-closed");
          }
        } catch (error) { failures.push(error); }
        finally { if (result.exited && this.runtimes.get(agent.agentId) === runtime) this.runtimes.delete(agent.agentId); }
      });
    }
    if (failures.length) {
      const error = new AggregateError(failures, "CLOSE_PERSISTENCE_FAILED: all owned exits attempted");
      this.recordLifecycleFailure(error); throw error;
    }
    if (unconfirmed.length) throw new StateError("CLOSE_NOT_CONFIRMED", unconfirmed.join(","));
    return agents.map((agent) => this.requireAgent(agent.agentId));
  }

  stop(agentId: string, reason: Parameters<StateCore["markStopped"]>[1], observation?: RuntimeObservation): void {
    if (!this.state.getAgent(agentId)) return;
    this.state.markStopped(agentId, reason, observation);
    this.dropUndeliveredInbound(agentId, "reader-exited");
  }
  private handleRuntimeEvent(agentId: string, event: RuntimeLifecycleEvent): void {
    const agent = this.requireAgent(agentId);
    if (event.type === "public_text") {
      this.state.appendPublicText(agentId, event.delta);
    } else if (event.type === "delivered") {
      const message = this.state.getMessage(event.messageId);
      if (message?.toAgentId !== agentId) return;
      const wasDelivered = message.status === "delivered";
      const stored = this.markDelivered(event.messageId, event.observation.observedAt);
      // A read that arrives after the send settled upgrades any pending outcome and
      // notifies the sender once; an in-window read is consumed by the send itself
      // and emits no event here, so it stays receipt-free. A late event cannot
      // resurrect a dropped/failed terminal outcome or emit a contradictory receipt.
      if (!wasDelivered && stored.status === "delivered") this.notifyOutcome(stored, "delivered", event.observation.observedAt);
    } else if (event.type === "settled") {
      // A settle alone does not discharge: the turn may have ended to wait on its
      // own subagent, so completion is measured by a reply, not by going idle.
      this.state.markActivity(agentId, "idle", event.observation);
    } else if (event.type === "turn_error") {
      // A settled turn ended with a model/provider error: the child cannot report
      // for itself, so record the reason and wake the parent with a notification.
      this.state.markTurnError(agentId, event.error, event.observation);
      // The errored turn already wakes the direct parent on its own, so only the
      // parent's read bounds disarm — a second alert would repeat the same failure.
      // Other senders' bounds keep timing and get their own evidence at expiry;
      // unread messages stay armed too — they still queue behind later turns.
      const parentId = agent.parentAgentId;
      for (const message of this.state.getMessages(agentId)) {
        if (message.toAgentId !== agentId || message.fromAgentId !== parentId || !message.expectsReply || !message.readAt || message.doneAt) continue;
        this.deadlines.disarm(message.messageId);
      }
      this.notifyTurnError(agentId, event);
    } else if (event.type === "runtime_fault") {
      if (agent.state === "closing" || agent.state === "closed") return;
      this.state.markRuntimeFault(agentId, event.fault, event.observation);
      this.notifyRuntimeFault(agentId, event.fault);
    } else if (event.type === "activity") {
      this.state.markActivity(agentId, event.activity, event.observation, event.toolName);
    } else {
      if (agent.state === "closing" || agent.state === "closed") return;
      if (event.reason === "unknown") {
        // A preceding process/bridge fault is diagnostic context, not proof of the
        // exit itself, so preserve the deterministic exit evidence too.
        const fault = { code: "PI_SUBAGENT_UNEXPECTED_EXIT", phase: "process" as const, message: formatUnexpectedExitMessage(event), observedAt: event.observation.observedAt };
        this.state.markRuntimeFault(agentId, fault, event.observation);
        this.notifyRuntimeFault(agentId, fault);
      }
      try { this.state.markStopped(agentId, event.reason === "normal" && agent.stopReason === "parent_exit" ? "parent_exit" : event.reason, event.observation); this.dropUndeliveredInbound(agentId, "reader-exited"); }
      finally {
        this.runtimes.delete(agentId);
        for (const child of this.state.getAgents(agentId)) void this.stopDescendants(child.agentId).catch((error: unknown) => { this.recordLifecycleFailure(error); });
      }
    }
  }

  /** Push one terminal outcome into the sender's own session; omitted senders keep only the status. */
  private notifyOutcome(message: MessageRecord, outcome: OutcomeReceipt["outcome"], observedAt: string, error?: string): void {
    if (message.fromAgentId === message.toAgentId) return;
    // An inbound peer message's sender is another root: its outcome travels as a peer frame, not a session injection.
    if (message.peer?.direction === "inbound") { this.sendPeerReceipt(message, outcome, observedAt, error); return; }
    const sender = this.state.getAgent(message.fromAgentId), peer = this.state.getAgent(message.toAgentId) ?? (message.peer ? { name: message.peer.name } : undefined);
    try { this.runtimes.get(message.fromAgentId)?.deliverOutcomeReceipt?.({ toAgentId: message.fromAgentId, peerAgentId: message.toAgentId, messageId: message.messageId, outcome, observedAt, ...(sender?.name ? { senderName: sender.name } : {}), ...(peer?.name ? { peerName: peer.name } : {}), ...(error ? { error } : {}) }); }
    catch { /* receipts are best-effort bookkeeping, never lifecycle failures */ }
  }

  /** One notification per errored turn into the parent's own session; best-effort like receipts. */
  private notifyTurnError(agentId: string, event: Extract<RuntimeLifecycleEvent, { type: "turn_error" }>): void {
    const agent = this.requireAgent(agentId);
    if (!agent.parentAgentId) return;
    try { this.runtimes.get(agent.parentAgentId)?.deliverTurnError?.({ toAgentId: agent.parentAgentId, childAgentId: agentId, ...(agent.name ? { childName: agent.name } : {}), error: event.error, observedAt: event.observation.observedAt }); }
    catch { /* notifications are best-effort bookkeeping, never lifecycle failures */ }
  }

  /** Notify the direct parent about deterministic runtime/protocol evidence. */
  private notifyRuntimeFault(agentId: string, fault: Extract<RuntimeLifecycleEvent, { type: "runtime_fault" }>["fault"]): void {
    const agent = this.requireAgent(agentId);
    if (!agent.parentAgentId) return;
    const receipt: RuntimeFaultReceipt = { toAgentId: agent.parentAgentId, childAgentId: agentId, ...(agent.name ? { childName: agent.name } : {}), ...fault };
    try { this.runtimes.get(agent.parentAgentId)?.deliverRuntimeFault?.(receipt); }
    catch { /* notifications are best-effort bookkeeping, never lifecycle failures */ }
  }

  /** An explicit close cancels only completion waits owned by the caller. */
  private cancelCompletionExpectations(callerId: string, agentId: string, cancelledAt: string): void {
    for (const message of this.state.getMessages()) {
      if (message.fromAgentId !== callerId || message.toAgentId !== agentId || !message.expectsReply || !message.readAt || message.doneAt || message.completionCancelledAt) continue;
      const cancelled = this.state.markMessageCompletionCancelled(message.messageId, cancelledAt);
      this.deadlines.disarm(cancelled.messageId);
    }
  }

  /** A recipient that ended before reading cannot read queued messages; record and report that. */
  private dropUndeliveredInbound(agentId: string, reason: string): void {
    for (const message of this.state.getMessages()) {
      if (message.toAgentId !== agentId || !["accepted", "unknown"].includes(message.status) || message.readAt) continue;
      const dropped = this.state.markMessageDelivery(message.messageId, "dropped", `PI_SUBAGENT_DROPPED: ${reason}`);
      this.deadlines.disarm(message.messageId);
      if (dropped.status === "dropped") this.notifyOutcome(dropped, "dropped", dropped.updatedAt, dropped.error);
    }
  }

  /** Mark a request done only when a correlated reply exists after its readAt.
   * Delivery and reply frames can land in one socket batch, so this also checks
   * replies accepted before the request's read acknowledgement arrived. */
  private markDelivered(messageId: string, observedAt?: string): MessageRecord {
    const stored = this.state.markMessageDelivery(messageId, "delivered", undefined, observedAt);
    const readAt = stored.readAt;
    if (!readAt || stored.doneAt || !stored.expectsReply) return stored;
    const reply = this.state.getMessages().find((candidate) => candidate.replyToMessageId === stored.messageId && candidate.createdAt >= readAt);
    if (reply) { this.state.markMessageDone(stored.messageId, reply.createdAt); this.deadlines.disarm(stored.messageId); }
    return this.state.getMessage(stored.messageId) ?? stored;
  }

  /** A correlated final report completes exactly the request it names. */
  private completeReply(reply: MessageRecord): void {
    if (!reply.replyToMessageId) return;
    const request = this.state.getMessage(reply.replyToMessageId);
    if (!request || !request.expectsReply || !request.readAt || request.doneAt || request.completionCancelledAt) return;
    if (reply.createdAt < request.readAt) return;
    this.state.markMessageDone(request.messageId, reply.createdAt);
    this.deadlines.disarm(request.messageId);
  }

  /** Reply due time is a renewable behavior-policy alert: report, advance the request watchdog, and wake the sender. */
  private onReplyDue(messageId: string): void {
    const message = this.state.getMessage(messageId);
    if (!message || !message.expectsReply || message.doneAt || message.completionCancelledAt) return;
    // "done" here means a reply was observed; a message only read is still unanswered.
    if (message.status === "dropped" || message.status === "failed") return;
    // No live sender runtime means nobody can be woken: leave the bound untouched so a
    // later runtime registration restores the expired watchdog and retries the alert.
    if (!this.runtimes.get(message.fromAgentId)?.deliverWatchdogAlert) return;
    // The bound renews every cycle regardless of recipient state: replyAlertCount tracks the
    // number of elapsed periods, and the expired replyDueAt is always pushed forward. The
    // alert itself is held back while the recipient cannot act on it — a stopped/closed child
    // or an offline peer does not get a wake, but the next period after it comes back does.
    // Child starting counts as "coming back" — it is being woken by the message pipeline.
    const target = this.state.getAgent(message.toAgentId);
    if (target) {
      const notified = target.state === "open" || target.state === "starting";
      this.renewAndAlert(message, this.clock.now(), notified);
      return;
    }
    if (message.peer) {
      const peer = this.peer;
      // Fail-open when there is no probe: we cannot know the peer is offline, so renew and
      // alert as if reachable — the sender should be told the bound elapsed.
      if (!peer) { this.renewAndAlert(message, this.clock.now(), true); return; }
      // Guard against overlapping cycles while isOnline is in flight — restore() re-arms the same
      // expired replyDueAt and would otherwise fire a second onReplyDue for the same message.
      if (this.replyDueInFlight.has(messageId)) return;
      this.replyDueInFlight.add(messageId);
      void peer.isOnline(message.peer.agentId).then((online) => {
        // Re-check after the async hop: another event may have settled the request meanwhile,
        // and dispose() may have run while the probe was in flight.
        if (this.peerDisposed) return;
        const current = this.state.getMessage(messageId);
        if (!current || current.doneAt || current.completionCancelledAt || current.status === "dropped" || current.status === "failed") return;
        this.renewAndAlert(current, this.clock.now(), online === true);
      }).catch(() => {
        if (this.peerDisposed) return;
        const current = this.state.getMessage(messageId);
        if (current && !current.doneAt && !current.completionCancelledAt && current.status !== "dropped" && current.status !== "failed") {
          this.renewAndAlert(current, this.clock.now(), false);
        }
      }).finally(() => { this.replyDueInFlight.delete(messageId); });
      return;
    }
    // Non-peer message to a non-agent: unreachable in practice (agent records are never
    // deleted), but explicit so the deadline cannot silently vanish.
    this.renewAndAlert(message, this.clock.now(), true);
  }

  /** Advance the deadline. When deliverAlert is true the alert fires and the alert counter
   *  increments; when false only replyDueAt is pushed forward (markReplyRenewed). */
  private renewAndAlert(message: MessageRecord, observedAt: string, deliverAlert: boolean): void {
    const expiredReplyDueAt = message.replyDueAt ?? new Date(Date.parse(message.replyAlertedAt ?? message.createdAt) + (message.replyWithinMs ?? 0)).toISOString();
    const nextReplyDueAt = new Date(Date.parse(observedAt) + (message.replyWithinMs ?? 0)).toISOString();
    let renewed: MessageRecord;
    try {
      renewed = deliverAlert
        ? this.state.markReplyAlerted(message.messageId, observedAt, nextReplyDueAt)
        : this.state.markReplyRenewed(message.messageId, observedAt, nextReplyDueAt);
    } catch (error) { this.recordLifecycleFailure(error); return; }
    this.deadlines.arm(renewed);
    if (deliverAlert) this.notifyWatchdogAlert(renewed, observedAt, expiredReplyDueAt);
  }

  /** The alert goes to the message sender — whoever set the bound owns the expectation. */
  private notifyWatchdogAlert(message: MessageRecord, observedAt: string, expiredReplyDueAt?: string): void {
    const target = this.state.getAgent(message.toAgentId);
    const name = target?.name ?? message.peer?.name ?? message.toAgentId;
    const inspect = message.peer ? "inspect with agent_peers" : "inspect with agent_status / agent_read";
    const replyDueAt = expiredReplyDueAt ?? message.replyDueAt ?? new Date(Date.parse(message.replyAlertedAt ?? message.createdAt) + (message.replyWithinMs ?? 0)).toISOString();
    const waitedMs = Math.max(0, Date.parse(observedAt) - Date.parse(message.createdAt));
    const expected = `${Math.round((message.replyWithinMs ?? 0) / 60_000)}min`;
    const alertCount = message.replyAlertCount ?? 1;
    const evidence = message.readAt
      ? `read at ${message.readAt} but no reply observed`
      : `still unread (${this.readState(message)})`;
    const state = `activity: ${target?.activity ?? "unknown"}, state: ${target?.state ?? "unknown"}`;
    const receipt: WatchdogAlertReceipt = {
      toAgentId: message.fromAgentId, childAgentId: message.toAgentId, alertKind: "overdue",
      ...(target?.name ? { childName: target.name } : {}),
      message: boundedText(`Agent did not reply within ${expected}: ${name} (${message.toAgentId}) · message ${message.messageId} · alert #${alertCount} · ${evidence} · ${state} · ${inspect}`, RUNTIME_FAULT_MESSAGE_MAX, "reply overdue"),
      alertCount,
      messageId: message.messageId, replyDueAt, waitedMs,
      ...(message.readAt ? { readAt: message.readAt } : {}),
      ...(target ? { activity: target.activity, agentState: target.state } : {}),
      observedAt,
    };
    try { this.runtimes.get(message.fromAgentId)?.deliverWatchdogAlert?.(receipt); }
    catch { /* notifications are best-effort bookkeeping, never lifecycle failures */ }
  }

  // ───────────────────────────── peer roots ─────────────────────────────

  /**
   * Send to a peer root. The local root is the only legal sender; the peer is described, never registered
   * as an Agent. Mirrors `send`: accepted, then up to a short read window, then a later receipt upgrades it.
   */
  async sendPeer(input: Omit<SendInput, "toAgentId"> & { peer: Omit<MessagePeer, "direction"> }): Promise<SendResult> {
    this.assertHealthy();
    const message = this.state.acceptPeerOutbound(input);
    this.deadlines.arm(message);
    if (message.replyToMessageId) this.completeReply(message);
    return this.deliverPeer(message);
  }

  private async deliverPeer(message: MessageRecord): Promise<SendResult> {
    const endpoint = this.peer;
    const peer = message.peer!;
    if (!endpoint) return this.finishPeerSend(message, "failed", "PEER_DISABLED: peer messaging is not available");
    const local = endpoint.local();
    const frame: PeerMessageFrame = {
      type: "peer_message", messageId: message.messageId, fromAgentId: message.fromAgentId, fromRootSessionId: local.rootSessionId,
      ...(local.name ? { fromName: local.name } : {}), ...(local.cwd ? { fromCwd: local.cwd } : {}),
      toAgentId: message.toAgentId, text: message.text, delivery: message.delivery, createdAt: message.createdAt, expectsReply: message.expectsReply,
      ...(message.replyWithinMs === undefined ? {} : { replyWithinMs: message.replyWithinMs }),
      ...(message.replyToMessageId === undefined ? {} : { replyToMessageId: message.replyToMessageId }),
    };
    // Registered before the frame leaves: the receiver may read and acknowledge before its ack arrives.
    let resolveRead!: (readAt: string) => void;
    const read = new Promise<string>((resolve) => { resolveRead = resolve; });
    this.peerReadWaiters.set(message.messageId, { promise: read, resolve: resolveRead });
    try {
      let ack: PeerAckFrame | undefined;
      // `possiblySent` is sticky across attempts: once any attempt may have reached the receiver, a later
      // "peer absent" cannot prove the message was never delivered.
      let possiblySent = false;
      let failure: PeerTransportError | undefined;
      // A repeat with the same messageId is idempotent at the receiver, so one retry is safe.
      for (let attempt = 0; attempt < 2 && !ack; attempt++) {
        try {
          const response = await endpoint.transport.message({ agentId: peer.agentId, rootSessionId: peer.rootSessionId }, frame);
          // An answer to some other message is not an answer to this one.
          if (response.messageId !== message.messageId) throw new PeerTransportError("invalid", "peer_ack names a different message");
          ack = response; failure = undefined;
        } catch (error) {
          failure = error instanceof PeerTransportError ? error : new PeerTransportError("invalid", String(error));
          if (failure.kind !== "offline") possiblySent = true;
          // A peer that is simply absent will not answer a retry either.
          else break;
        }
      }
      // Read evidence that already arrived is authoritative whatever happened to the ack.
      const early = ack?.status === "delivered" && ack.readAt ? ack.readAt : await this.settledRead(read);
      if (!ack) {
        if (early) return this.sendResult(this.markDelivered(message.messageId, early));
        // Only a failure with no chance of delivery is a definite failure; anything else stays undecided.
        if (failure?.kind === "offline" && !possiblySent) return this.finishPeerSend(message, "failed", `PEER_OFFLINE: ${failure.message}`);
        return this.finishPeerSend(message, "unknown", failure?.message ?? "PEER_UNKNOWN");
      }
      if (ack.result === "rejected") return this.finishPeerSend(message, "failed", ack.error ?? "PEER_REJECTED");
      // A repeat reports the receiver's known state; map every one of them, never invent "still queued".
      if (ack.status === "dropped" || ack.status === "failed") return this.finishPeerSend(message, ack.status, ack.error);
      if (ack.status === "unknown" && !early) return this.finishPeerSend(message, "unknown", ack.error ?? "PEER_UNKNOWN: receiver restarted before the message was read");
      let readAt = early;
      if (!readAt) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        readAt = await Promise.race([read, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), endpoint.readConfirmTimeoutMs ?? READ_CONFIRM_TIMEOUT_MS); })]);
        clearTimeout(timer);
      }
      if (readAt) return this.sendResult(this.markDelivered(message.messageId, readAt), ack.activity);
      return this.sendResult(this.state.markMessageDelivery(message.messageId, "accepted"), ack.activity);
    } finally { this.peerReadWaiters.delete(message.messageId); }
  }

  /** A read acknowledgement that has already been delivered to the waiter, without waiting for a new one. */
  private async settledRead(read: Promise<string>): Promise<string | undefined> {
    const none = Symbol("pending");
    const value = await Promise.race([read, Promise.resolve(none)]);
    return value === none ? undefined : (value as string);
  }

  private finishPeerSend(message: MessageRecord, status: MessageRecord["status"], error?: string): SendResult {
    const stored = this.state.markMessageDelivery(message.messageId, status, error);
    if (stored.status === "failed" || stored.status === "dropped") this.deadlines.disarm(stored.messageId);
    return this.sendResult(stored);
  }

  /** Answer one peer request. `peer_info` is handled by the owner of the session, not here. */
  async handlePeerRequest(frame: PeerRequestFrame): Promise<PeerAckFrame | undefined> {
    if (frame.type === "peer_message") return this.receivePeer(frame);
    if (frame.type === "peer_delivered") return this.onPeerDelivered(frame);
    if (frame.type === "peer_dropped") return this.onPeerDropped(frame);
    if (frame.type === "peer_resumed") return this.onPeerResumed(frame);
    return undefined;
  }

  private reject(messageId: string, error: string): PeerAckFrame { return { type: "peer_ack", messageId, result: "rejected", error }; }

  /** Synchronous on purpose: no await between the admission gate and the append, so no window to change under it. */
  receivePeer(frame: PeerMessageFrame): PeerAckFrame {
    const endpoint = this.peer;
    if (!endpoint) return this.reject(frame.messageId, "PEER_DISABLED: peer messaging is not available");
    const refused = endpoint.admit();
    if (refused) return this.reject(frame.messageId, refused);
    try { this.assertHealthy(); } catch (error) { return this.reject(frame.messageId, `PEER_UNAVAILABLE: ${String(error)}`); }
    const local = endpoint.local();
    if (frame.toAgentId !== local.agentId) return this.reject(frame.messageId, "PEER_TARGET_MISMATCH: not this root");
    // A repeat of an accepted message is not new traffic, so it must not be refused by the limiter.
    const repeated = this.state.getMessage(frame.messageId) !== undefined;
    if (!repeated && endpoint.limiter && !endpoint.limiter.allow(frame.fromAgentId)) return this.reject(frame.messageId, "PEER_RATE_LIMITED: too many peer messages");
    let accepted;
    try {
      accepted = this.state.acceptPeerInbound({
        messageId: frame.messageId, fromAgentId: frame.fromAgentId, fromRootSessionId: frame.fromRootSessionId,
        ...(frame.fromName ? { fromName: frame.fromName } : {}), ...(frame.fromCwd ? { fromCwd: frame.fromCwd } : {}),
        toAgentId: frame.toAgentId, text: frame.text, delivery: frame.delivery, createdAt: frame.createdAt, expectsReply: frame.expectsReply,
        ...(frame.replyWithinMs === undefined ? {} : { replyWithinMs: frame.replyWithinMs }),
        ...(frame.replyToMessageId === undefined ? {} : { replyToMessageId: frame.replyToMessageId }),
      });
    } catch (error) {
      const text = String(error instanceof StateError ? error.message : error);
      return this.reject(frame.messageId, text.startsWith("PEER_") || /^[A-Z_]+:/.test(text) ? text : `PEER_REJECTED: ${text}`);
    }
    if (accepted.duplicate) {
      // Never replay: report what is already known, and never answer a terminal state as accepted.
      const known = accepted.message;
      return { type: "peer_ack", messageId: known.messageId, result: "accepted", status: known.status, ...(known.readAt ? { readAt: known.readAt } : {}), ...(endpoint.activity() ? { activity: endpoint.activity() } : {}), ...(known.error ? { error: known.error } : {}) };
    }
    try { endpoint.enqueueInbound(accepted.message); }
    catch (error) {
      try { this.state.markMessageDelivery(accepted.message.messageId, "failed", `PEER_ENQUEUE_FAILED: ${String(error)}`); } catch (inner) { this.recordLifecycleFailure(inner); }
      return this.reject(frame.messageId, `PEER_ENQUEUE_FAILED: ${String(error)}`);
    }
    // A reply proves its author read the request even if that read receipt was lost.
    if (accepted.message.replyToMessageId) this.completeReply(accepted.message);
    if (accepted.inferredRead) this.onPeerReadEvidence(accepted.inferredRead, accepted.inferredRead.readAt ?? frame.createdAt);
    const activity = endpoint.activity();
    return { type: "peer_ack", messageId: accepted.message.messageId, result: "accepted", ...(activity ? { activity } : {}) };
  }

  /** Apply read evidence to a peer request: wake an inline sender, or upgrade and notify exactly once. */
  private onPeerReadEvidence(request: MessageRecord, readAt: string): void {
    const waiter = this.peerReadWaiters.get(request.messageId);
    if (waiter) { waiter.resolve(readAt); return; }
    this.notifyOutcome(request, "delivered", readAt);
  }

  /** A receipt must match a local outbound peer record in every identifying field before it may change anything. */
  private outboundForReceipt(frame: PeerDeliveredFrame | PeerDroppedFrame): MessageRecord | PeerAckFrame {
    const message = this.state.getMessage(frame.messageId);
    const peer = message?.peer;
    if (!message || !peer || peer.direction !== "outbound" || peer.agentId !== frame.readerAgentId || peer.rootSessionId !== frame.readerRootSessionId ||
      message.toAgentId !== frame.readerAgentId || message.fromAgentId !== frame.toAgentId) return this.reject(frame.messageId, "PEER_RECEIPT_UNKNOWN: no matching outbound message");
    return message;
  }

  private onPeerDelivered(frame: PeerDeliveredFrame): PeerAckFrame {
    const message = this.outboundForReceipt(frame);
    if ("type" in message) return message;
    const wasDelivered = message.status === "delivered";
    // Persist the read first, always. The waiter only decides whether a separate receipt is also needed:
    // letting it stand in for the write would lose the evidence if the original ack never arrives.
    const stored = this.markDelivered(message.messageId, frame.readAt);
    const waiter = this.peerReadWaiters.get(message.messageId);
    if (waiter) waiter.resolve(stored.readAt ?? frame.readAt);
    else if (!wasDelivered && stored.status === "delivered") this.notifyOutcome(stored, "delivered", frame.readAt);
    return { type: "peer_ack", messageId: message.messageId, result: "accepted", status: stored.status };
  }

  private onPeerDropped(frame: PeerDroppedFrame): PeerAckFrame {
    const message = this.outboundForReceipt(frame);
    if ("type" in message) return message;
    const stored = this.state.markMessageDelivery(message.messageId, "dropped", frame.error ?? "PI_SUBAGENT_DROPPED: peer ended before reading");
    // A read that already landed is authoritative: a late drop notice must neither overwrite it nor cancel a reply wait that is still valid.
    if (stored.status === "dropped") {
      this.deadlines.disarm(message.messageId);
      if (message.status !== "dropped") this.notifyOutcome(stored, "dropped", frame.observedAt, stored.error);
    }
    return { type: "peer_ack", messageId: message.messageId, result: "accepted", status: stored.status };
  }

  /**
   * A peer that restarted announces itself by naming the inbound expectsReply messages it still owes
   * a reply to. The IDs are the unforgeable credential: each must resolve to a local outbound record
   * whose peer.agentId, peer.rootSessionId, toAgentId and fromAgentId all match the frame's claimed
   * identities. Any ID that fails validation invalidates the whole frame — a forged peer_resumed
   * cannot inject notifications into a sender session.
   */
  private onPeerResumed(frame: PeerResumedFrame): PeerAckFrame {
    const endpoint = this.peer;
    if (!endpoint) return this.reject(frame.messageId, "PEER_DISABLED: peer messaging is not available");
    // Validate every claimed ID; any record that does not name this peer invalidates the whole frame.
    const matched: MessageRecord[] = [];
    for (const messageId of frame.pendingMessageIds) {
      const message = this.state.getMessage(messageId);
      const peer = message?.peer;
      if (!message || !peer || peer.direction !== "outbound" || peer.agentId !== frame.readerAgentId || peer.rootSessionId !== frame.readerRootSessionId ||
        message.toAgentId !== frame.readerAgentId || message.fromAgentId !== frame.toAgentId) {
        return this.reject(frame.messageId, `PEER_RESUMED_INVALID: unknown outbound message ${messageId}`);
      }
      matched.push(message);
    }
    // Distinct senders among the matched messages — usually just the local root.
    const senders = new Map<string, MessageRecord[]>();
    for (const message of matched) {
      const list = senders.get(message.fromAgentId) ?? [];
      list.push(message);
      senders.set(message.fromAgentId, list);
    }
    for (const [senderId, messages] of senders) {
      try {
        this.runtimes.get(senderId)?.deliverPeerResumed?.({
          toAgentId: senderId,
          peerAgentId: frame.readerAgentId,
          peerRootSessionId: frame.readerRootSessionId,
          ...(frame.peerName ? { peerName: frame.peerName } : {}),
          ...(frame.peerCwd ? { peerCwd: frame.peerCwd } : {}),
          pendingMessageIds: messages.map((m) => m.messageId),
          observedAt: frame.observedAt,
        });
      } catch { /* notifications are best-effort bookkeeping, never lifecycle failures */ }
    }
    return { type: "peer_ack", messageId: frame.messageId, result: "accepted" };
  }

  /** Tell a peer its message was read or dropped; best effort, retried while this process lives. */
  private sendPeerReceipt(message: MessageRecord, outcome: OutcomeReceipt["outcome"], observedAt: string, error?: string): void {
    const endpoint = this.peer, peer = message.peer;
    if (!endpoint || !peer || this.peerDisposed) return;
    const local = endpoint.local();
    const target = { agentId: peer.agentId, rootSessionId: peer.rootSessionId };
    const base = { messageId: message.messageId, readerAgentId: local.agentId, readerRootSessionId: local.rootSessionId, toAgentId: message.fromAgentId };
    const attempt = (): Promise<PeerAckFrame> => outcome === "delivered"
      ? endpoint.transport.delivered(target, { type: "peer_delivered", ...base, readAt: message.readAt ?? observedAt })
      : endpoint.transport.dropped(target, { type: "peer_dropped", ...base, observedAt, ...(error ? { error: boundedText(error, 2048) } : {}) });
    const schedule = endpoint.receiptRetryMs ?? PEER_RECEIPT_RETRY_MS;
    const run = (async () => {
      for (const delay of schedule) {
        if (delay > 0) await new Promise<void>((resolve) => { const timer = setTimeout(() => { this.peerReceiptTimers.delete(timer); resolve(); }, delay); timer.unref?.(); this.peerReceiptTimers.add(timer); });
        if (this.peerDisposed) return;
        try {
          const ack = await attempt();
          // Only a matching, accepted answer ends the retries; anything else is tried again on the next slot.
          if (ack.messageId === message.messageId && ack.result === "accepted") return;
        } catch { /* retry on the next slot; the sender's reply also proves the read */ }
      }
    })().catch(() => {});
    this.peerReceipts.add(run);
    void run.finally(() => this.peerReceipts.delete(run));
  }

  /** Parent exit stops processes without deliberately closing persistent relationships. */
  /** Parent exit stops processes without deliberately closing persistent relationships. */
  async suspend(agentId: string): Promise<void> { await this.stopDescendants(agentId); }

  /**
   * Shutdown of the tree owner: like suspend, but final. From the first call no process starts any more (a
   * create or wake in flight fails with ROOT_SHUTTING_DOWN), and the subtree is swept again until no
   * descendant is left running, so a child created while the walk was under way is stopped too.
   */
  async shutdownTree(rootId: string): Promise<void> {
    this.shuttingDown = true;
    for (let pass = 0; pass < 5; pass++) {
      await this.stopDescendants(rootId);
      // Closes, adoptions and starts already running finish (each is bounded by its runtime's timeouts)
      // before the walk is judged: a close in progress has not confirmed anything yet.
      await Promise.allSettled([...this.starts.values(), ...this.agentOperations.values()]);
      const running = this.descendantsOf(rootId).some((agent) => ["open", "starting", "closing"].includes(agent.state) && this.runtimes.has(agent.agentId));
      if (!running) return;
    }
  }

  /**
   * Reload of the tree root: release every open descendant to the next code generation as plain data,
   * leaving the processes and native state untouched. All or nothing — refuses (and changes nothing) when
   * any descendant is mid-transition or not detachable; the caller then falls back to `suspend`.
   */
  async handoff(rootId: string, reclaim?: (handoff: AgentRuntimeHandoff) => AdoptionEntry): Promise<AgentRuntimeHandoff[]> {
    this.assertHealthy();
    const descendants = this.descendantsOf(rootId);
    const open: Array<{ agent: AgentRecord; runtime: AgentRuntime }> = [];
    for (const agent of descendants) {
      if (["starting", "closing"].includes(agent.state) || this.starts.has(agent.agentId) || this.stops.has(agent.agentId) || this.agentOperations.has(agent.agentId)) throw new StateError("HANDOFF_UNAVAILABLE", `${agent.agentId} is changing state`);
      if (agent.state === "unknown" && this.runtimes.has(agent.agentId)) throw new StateError("HANDOFF_UNAVAILABLE", `${agent.agentId} has an unconfirmed process`);
      if (agent.state !== "open") continue;
      const runtime = this.runtimes.get(agent.agentId);
      if (!runtime?.detach || runtime.canDetach?.(agent) === false) throw new StateError("HANDOFF_UNAVAILABLE", `${agent.agentId} has no detachable runtime`);
      open.push({ agent, runtime });
    }
    const handoffs: AgentRuntimeHandoff[] = [];
    // Deepest first: once a parent is released, no descendant still owned by this generation can emit an
    // event (turn error, fault, receipt) that would need that parent's runtime to be delivered.
    open.reverse();
    try {
      for (const { agent, runtime } of open) {
        handoffs.push(await runtime.detach!(agent));
        this.runtimes.delete(agent.agentId);
      }
    } catch (error) {
      // Roll back: this generation takes back what it already released, so the caller's ordinary stop
      // confirms each exit (or leaves the Agent unknown) instead of signalling a process nobody owns.
      // Without a reclaim the released children are reported for the caller to end.
      if (reclaim && handoffs.length) { await this.adoptTree(handoffs.map(reclaim)); handoffs.length = 0; }
      throw Object.assign(new StateError("HANDOFF_FAILED", error instanceof Error ? error.message : String(error)), { detached: handoffs });
    }
    return handoffs;
  }

  /**
   * Re-register children adopted from the previous code generation (or taken back after a failed handoff);
   * their records are already open. Two phases:
   * 1. Synchronously, before any attach, every entry gets a registered runtime — the transport runtime, or
   *    the entry's fallback owner when none can be built or the process can only be ended. An event a child
   *    replays while attaching (a turn error for its parent, a receipt for a sibling) therefore always finds
   *    its recipient, whatever order the entries come in.
   * 2. One agent operation per entry, registered in the same synchronous step, so a reload or close that
   *    starts meanwhile sees the Agent as changing state (handoff refuses, close waits) and two generations
   *    never own the process at once. `attach` must subscribe synchronously.
   * A failed entry is closed through its registered runtime. Only a confirmed exit releases it: the Agent is
   * stopped (it restarts with new code on its next wake), or a close queued meanwhile finds it gone. Otherwise
   * the runtime stays, so the Agent is unknown with an owner a later close can retry — never "exited" for
   * lack of a runtime. Entries for Agents without a record are the caller's to end.
   */
  async adoptTree(entries: readonly AdoptionEntry[]): Promise<Array<{ runtime?: AgentRuntime; error?: unknown }>> {
    // Preflight without side effects: a batch is prepared completely or not at all.
    for (const entry of entries) this.requireAgent(entry.agentId);
    const prepared = entries.map((entry) => {
      const agent = this.requireAgent(entry.agentId);
      let runtime: AgentRuntime | undefined;
      let error: unknown;
      if (agent.state !== "open") error = new StateError("HANDOFF_UNAVAILABLE", `${entry.agentId} is not open`);
      else if (!entry.attach) error = new StateError("HANDOFF_UNAVAILABLE", `${entry.agentId} can only be ended`);
      else { try { runtime = this.runtimeFactory.create(agent); } catch (caught) { error = caught; } }
      runtime ??= entry.fallback();
      this.setRuntime(entry.agentId, runtime);
      return { entry, runtime, error };
    });
    return Promise.all(prepared.map((item) => this.withAgentOperation(item.entry.agentId, async () => {
      if (item.error === undefined) {
        try { await item.entry.attach!(item.runtime, this.requireAgent(item.entry.agentId)); return { runtime: item.runtime }; }
        catch (error) { item.error = error; }
      }
      let exited = false;
      try { exited = (await item.runtime.close(this.requireAgent(item.entry.agentId))).exited; } catch { /* unconfirmed */ }
      if (exited && this.runtimes.get(item.entry.agentId) === item.runtime) this.runtimes.delete(item.entry.agentId);
      this.recordAdoptFailure(item.entry.agentId, exited);
      return { error: item.error };
    })));
  }

  /** One-entry adoptTree that rejects with the entry's failure. */
  async adopt(agentId: string, attach: AdoptionEntry["attach"], fallback: AdoptionEntry["fallback"]): Promise<AgentRuntime> {
    const [result] = await this.adoptTree([{ agentId, ...(attach ? { attach } : {}), fallback }]);
    if (!result!.runtime) throw result!.error;
    return result!.runtime;
  }

  /**
   * Converge the record on this attempt's exit evidence, whatever state it was in. Unconfirmed: never
   * wakeable (unknown), and the owner stays registered for a later close. Confirmed: an open or unknown
   * Agent becomes stopped; stopped and closed stay. Only a close actually in progress (closing) is left to
   * finish from the same evidence itself.
   */
  private recordAdoptFailure(agentId: string, exited: boolean): void {
    const state = this.state.getAgent(agentId)?.state;
    if (!state || state === "closing") return;
    if (exited) { if (state === "open" || state === "unknown" || state === "starting") this.stop(agentId, "unknown"); }
    // Written even when already unknown in memory (a ledger restore): the native record must say so too.
    else this.state.markCloseUnconfirmed(agentId);
  }

  /**
   * Processes this generation still owns without proof of exit (unknown Agents with a registered owner), for
   * the pending-exit ledger the next owner of the tree takes over.
   */
  unresolvedExits(rootId: string): Array<{ agentId: string; pid: number; processIdentity: string; fifoIn?: string; fifoOut?: string }> {
    const result: Array<{ agentId: string; pid: number; processIdentity: string; fifoIn?: string; fifoOut?: string }> = [];
    for (const agent of this.descendantsOf(rootId)) {
      // Healthy (open) children are owned and die with this root; only unconfirmed exits are pending.
      if (agent.state !== "unknown" && agent.state !== "closing") continue;
      const record = this.runtimes.get(agent.agentId)?.pendingExit?.();
      if (record) result.push({ agentId: agent.agentId, ...record });
    }
    return result;
  }

  private descendantsOf(agentId: string): AgentRecord[] {
    const result: AgentRecord[] = [];
    const visit = (id: string) => { for (const child of this.state.getAgents(id)) { result.push(child); visit(child.agentId); } };
    visit(agentId);
    return result;
  }
  private stopDescendants(agentId: string): Promise<void> {
    const pending = this.stops.get(agentId);
    if (pending) return pending;
    const stopping = this.stopSubtree(agentId);
    this.stops.set(agentId, stopping);
    void stopping.finally(() => { if (this.stops.get(agentId) === stopping) this.stops.delete(agentId); }).catch(() => {});
    return stopping;
  }
  private async stopSubtree(agentId: string): Promise<void> {
    const agent = this.requireAgent(agentId);
    if (agent.state === "closed" || agent.state === "closing") return;
    const failures: unknown[] = [];
    try {
      if (agent.state !== "unknown" || this.runtimes.has(agentId)) { this.state.markStopped(agentId, "parent_exit", agent.lastObservation); this.dropUndeliveredInbound(agentId, "reader-exited"); }
    } catch (error) { failures.push(error); }
    const children = await Promise.allSettled(this.state.getAgents(agentId).map((child) => this.stopDescendants(child.agentId)));
    for (const child of children) if (child.status === "rejected") failures.push(child.reason);
    await this.starts.get(agentId)?.catch(() => {});
    const runtime = this.runtimes.get(agentId);
    if (runtime) {
      await this.withAgentOperation(agentId, async () => {
        const current = this.requireAgent(agentId);
        if (this.runtimes.get(agentId) !== runtime) return;
        let result;
        try { result = await runtime.close(current); } catch (error) { failures.push(error); }
        if (result?.exited) {
          if (this.runtimes.get(agentId) === runtime) this.runtimes.delete(agentId);
        } else {
          try { this.state.markCloseUnconfirmed(agentId, { ...current.lastObservation, observedAt: result?.observedAt ?? new Date().toISOString() }); }
          catch (error) { failures.push(error); }
        }
      });
    }
    if (failures.length) {
      const error = new AggregateError(failures, "SUBTREE_CLEANUP_INCOMPLETE: process cleanup attempted; native state may be stale");
      this.recordLifecycleFailure(error); throw error;
    }
  }

  private async wakeChain(agentId: string): Promise<void> {
    this.assertHealthy();
    this.state.assertOpenChain(agentId);
    const agent = this.requireAgent(agentId);
    if (agent.parentAgentId) await this.wakeChain(agent.parentAgentId);
    this.assertHealthy();
    this.state.assertOpenChain(agentId);
    if (["stopped", "starting"].includes(this.requireAgent(agentId).state)) await this.startAgent(this.requireAgent(agentId));
  }
  private async startAgent(agent: AgentRecord): Promise<RuntimeObservation> {
    const pending = this.starts.get(agent.agentId);
    if (pending) return pending;
    const stopping = this.stops.get(agent.agentId);
    if (stopping) return stopping.then(() => {
      if (this.stops.get(agent.agentId) === stopping) this.stops.delete(agent.agentId);
      return this.startAgent(this.requireAgent(agent.agentId));
    });
    const start = this.withAgentOperation(agent.agentId, async () => {
      this.state.assertOpenChain(agent.agentId);
      const currentAgent = this.requireAgent(agent.agentId);
      if (!["stopped", "starting"].includes(currentAgent.state)) {
        if (currentAgent.state === "open" && currentAgent.lastObservation) return currentAgent.lastObservation;
        throw new StateError("CREATE_STATE_CHANGED", agent.agentId);
      }
      if (this.shuttingDown) {
        if (currentAgent.state === "starting") this.state.markStopped(agent.agentId, "parent_exit");
        throw new StateError("ROOT_SHUTTING_DOWN", `${agent.agentId}: the tree is stopping`);
      }
      const runtime = this.runtimeFor(currentAgent);
      try {
        const observation = await runtime.start(currentAgent);
        this.assertHealthy();
        this.state.assertOpenChain(agent.agentId);
        const current = this.requireAgent(agent.agentId);
        if (this.stops.has(agent.agentId) || (current.state === "stopped" && current.stopReason === "parent_exit" && currentAgent.state !== "stopped")) throw new StateError("CREATE_STATE_CHANGED", agent.agentId);
        if (this.runtimes.get(agent.agentId) !== runtime) throw new StateError("CREATE_STATE_CHANGED", agent.agentId);
        this.state.markStarted(agent.agentId, observation);
        return observation;
      } catch (error) {
        const current = this.requireAgent(agent.agentId);
        if (current.state !== "closing" && current.state !== "closed") {
          try {
            const result = await runtime.close(current);
            if (result.exited) {
              if (this.runtimes.get(agent.agentId) === runtime) this.runtimes.delete(agent.agentId);
              const latest = this.requireAgent(agent.agentId);
              if (!(latest.state === "stopped" && latest.stopReason === "unknown")) {
                this.state.markStopped(agent.agentId, "spawn_failed");
                this.dropUndeliveredInbound(agent.agentId, "spawn-failed");
              }
            } else this.state.markCloseUnconfirmed(agent.agentId);
          } catch { this.state.markCloseUnconfirmed(agent.agentId); }
        }
        throw error;
      }
    });
    this.starts.set(agent.agentId, start);
    void start.finally(() => { if (this.starts.get(agent.agentId) === start) this.starts.delete(agent.agentId); }).catch(() => {});
    return start;
  }
  private async withAgentOperation<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.agentOperations.get(agentId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.agentOperations.set(agentId, current);
    await previous;
    try { return await operation(); }
    finally {
      release();
      if (this.agentOperations.get(agentId) === current) this.agentOperations.delete(agentId);
    }
  }
  private requireAgent(agentId: string): AgentRecord {
    const agent = this.state.getAgent(agentId);
    if (!agent) throw new StateError("AGENT_NOT_FOUND", agentId);
    return agent;
  }
  private runtimeFor(agent: AgentRecord): AgentRuntime {
    const existing = this.runtimes.get(agent.agentId);
    if (existing) return existing;
    const runtime = this.runtimeFactory.create(agent);
    this.setRuntime(agent.agentId, runtime); return runtime;
  }
}
