import { randomIds, systemClock } from "./ids.ts";
import { StateCore, StateError } from "./state.ts";
import type {
  AgentConfigureInput, AgentCreateInput, AgentRecord, AgentRuntime, Clock, IdFactory, MessageRecord,
  OutcomeReceipt, ReadState, RuntimeFactory, RuntimeFaultReceipt, RuntimeLifecycleEvent, RuntimeObservation, SendInput, SendResult, NativeStatePort,
} from "./types.ts";
import { BUSY_ACTIVITIES } from "./types.ts";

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

  assertHealthy(): void { if (this.lifecycleFailure) throw this.lifecycleFailure; }
  private recordLifecycleFailure(error: unknown): void {
    this.lifecycleFailure ??= new StateError("LIFECYCLE_PERSISTENCE_FAILED", String(error));
  }
  constructor(port: NativeStatePort, private readonly runtimeFactory: RuntimeFactory, ids: IdFactory = randomIds, clock: Clock = systemClock) {
    this.state = new StateCore(port, ids, clock);
  }
  registerRoot(input: Omit<AgentCreateInput, "parentAgentId"> & { agentId: string }): AgentRecord { return this.state.registerRoot(input); }
  setRuntime(agentId: string, runtime: AgentRuntime): void {
    this.runtimes.set(agentId, runtime);
    runtime.onLifecycleEvent((event) => {
      if (this.runtimes.get(agentId) !== runtime) return;
      try { this.handleRuntimeEvent(agentId, event); } catch (error) { this.recordLifecycleFailure(error); }
    });
  }

  async create(input: AgentCreateInput): Promise<{ agent: AgentRecord; observation: RuntimeObservation }> {
    this.assertHealthy();
    const agent = this.state.createAgent(input);
    await this.wakeChain(agent.agentId);
    return { agent: this.requireAgent(agent.agentId), observation: this.requireAgent(agent.agentId).lastObservation! };
  }

  async send(input: SendInput): Promise<SendResult> {
    this.assertHealthy();
    if (this.interrupts.has(input.toAgentId)) throw new StateError("AGENT_INTERRUPTING", input.toAgentId);
    const message = this.state.acceptMessage(input);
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
    const stored = this.state.markMessageDelivery(message.messageId, status, result.error);
    return { ...stored, readState: this.readState(stored) };
  }

  /**
   * Explain why an accepted message has no read acknowledgement yet. A busy recipient
   * queues it behind the current turn, which can take arbitrarily long; an idle one
   * should have flushed it, so an overdue ack there is worth surfacing separately.
   */
  private readState(message: MessageRecord): ReadState {
    if (message.status === "delivered") return "read";
    if (message.status === "failed") return "rejected";
    if (message.status === "dropped") return "dropped";
    if (message.status !== "accepted") return "unknown";
    const recipient = this.state.getAgent(message.toAgentId);
    return recipient && BUSY_ACTIVITIES.includes(recipient.activity) ? "queued" : "unconfirmed";
  }

  /**
   * Interrupt pauses the current turn and nothing else. Queued inbound messages stay in
   * the native queue, so an interrupted agent still reads what was already sent to it and
   * the sender keeps a live message rather than a dropped one. Closing or exiting the
   * reader is what makes queued messages undeliverable, and those paths still drop them.
   */
  async interrupt(agentId: string) {
    this.assertHealthy();
    this.state.assertOpenChain(agentId);
    if (this.interrupts.has(agentId)) throw new StateError("AGENT_INTERRUPTING", agentId);
    this.interrupts.add(agentId);
    try {
      await this.starts.get(agentId)?.catch(() => {});
      this.state.assertOpenChain(agentId);
      const runtime = this.runtimes.get(agentId);
      const result = runtime ? await runtime.abort(this.requireAgent(agentId)) : { accepted: true, observedAt: new Date().toISOString() };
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

  async close(agentId: string): Promise<AgentRecord[]> {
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
    if (event.type === "delivered") {
      const message = this.state.getMessage(event.messageId);
      if (message?.toAgentId !== agentId) return;
      const wasDelivered = message.status === "delivered";
      this.state.markMessageDelivery(event.messageId, "delivered");
      // A read that arrives after the send settled upgrades any pending outcome and
      // notifies the sender once; an in-window read is consumed by the send itself
      // and emits no event here, so it stays receipt-free.
      if (!wasDelivered) this.notifyOutcome(message, "delivered", event.observation.observedAt);
    } else if (event.type === "settled") {
      this.state.markActivity(agentId, "idle", event.observation);
    } else if (event.type === "turn_error") {
      // A settled turn ended with a model/provider error: the child cannot report
      // for itself, so record the reason and wake the parent with a notification.
      this.state.markTurnError(agentId, event.error, event.observation);
      this.notifyTurnError(agentId, event);
    } else if (event.type === "runtime_fault") {
      if (agent.state === "closing" || agent.state === "closed") return;
      this.state.markRuntimeFault(agentId, event.fault, event.observation);
      this.notifyRuntimeFault(agentId, event.fault);
    } else if (event.type === "activity") {
      this.state.markActivity(agentId, event.activity, event.observation);
    } else {
      if (agent.state === "closing" || agent.state === "closed") return;
      if (event.reason === "unknown") {
        // A preceding process/bridge fault is diagnostic context, not proof of the
        // exit itself, so preserve the deterministic exit evidence too.
        const fault = { code: "PI_SUBAGENT_UNEXPECTED_EXIT", phase: "process" as const, message: "Agent runtime exited without a confirmed close", observedAt: event.observation.observedAt };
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
    const sender = this.state.getAgent(message.fromAgentId), peer = this.state.getAgent(message.toAgentId);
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

  /** A recipient that ended before reading cannot read queued messages; record and report that. */
  private dropUndeliveredInbound(agentId: string, reason: string): void {
    for (const message of this.state.getMessages()) {
      if (message.toAgentId !== agentId || message.status !== "accepted") continue;
      const dropped = this.state.markMessageDelivery(message.messageId, "dropped", `PI_SUBAGENT_DROPPED: ${reason}`);
      if (dropped.status === "dropped") this.notifyOutcome(dropped, "dropped", dropped.updatedAt, dropped.error);
    }
  }

  /** Parent exit stops processes without deliberately closing persistent relationships. */
  async suspend(agentId: string): Promise<void> { await this.stopDescendants(agentId); }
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
