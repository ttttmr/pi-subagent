import { randomUUID } from "node:crypto";
import { agentBatchPayload, type AgentMessagePayload } from "./message-batch.ts";
import { MESSAGE_BOX_CAPACITY, MESSAGE_BOX_WINDOW_MS } from "./types.ts";

/** A box's uncommitted items as plain data, for the same session's next code generation. */
export interface BoxHandoff { items: BoxedMessage[]; paused: boolean }

/** One inbound injection: the pi.sendMessage message plus its delivery mode. */
export interface BoxedMessage {
  message: AgentMessagePayload;
  deliverAs: "steer" | "followUp";
}

export interface MessageBoxOptions {
  /** Coalescing window, bounded from the first enqueue. */
  windowMs?: number;
  /** Flush threshold; busy recipients still retain ownership until a safe boundary. */
  capacity?: number;
  /** Query Pi dynamically, including startup before agent_start fires. */
  isIdle?: () => boolean;
  /** Called once after an envelope is confirmed in the active session context. */
  onConsumed?: (message: AgentMessagePayload) => void;
}

type InjectFn = (
  message: BoxedMessage["message"],
  options: { triggerTurn: boolean; deliverAs: "steer" | "followUp" },
) => void;

const ENVELOPE_ID_KEY = "piSubagentEnvelopeId";
interface SubmittedEnvelope { message: AgentMessagePayload; items: BoxedMessage[] }

function envelopeId(message: { details?: unknown }): string | undefined {
  if (!message.details || typeof message.details !== "object") return;
  const id = (message.details as Record<string, unknown>)[ENVELOPE_ID_KEY];
  return typeof id === "string" ? id : undefined;
}

/**
 * Receiver-side batching and queue ownership. Busy messages stay here until a safe
 * boundary appends them as context, outside Pi's clearable steering/follow-up queues.
 * Idle arrivals wake one run. Escape pauses old buffered work until a new run or arrival.
 * Handoffs remain tracked until message_end or active-branch reconciliation proves commit.
 */
export class MessageBox {
  private pending: BoxedMessage[] = [];
  private readonly submitted = new Map<string, SubmittedEnvelope>();
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private paused = false;
  private waking = false;
  /** Restored items wait for the session's link before anything is injected; see hold(). */
  private held = false;

  constructor(private readonly inject: InjectFn, private readonly options: MessageBoxOptions = {}) {}

  get size(): number { return this.pending.length; }
  get hasUnconfirmed(): boolean { return this.submitted.size > 0; }
  /** True after dispose, when a new arrival can no longer be accepted. */
  get sealed(): boolean { return this.disposed; }

  /** Throws once sealed: an arrival nobody will deliver must be refused, never acknowledged and dropped. */
  enqueue(item: BoxedMessage): void {
    if (this.disposed) throw new Error("PI_SUBAGENT_MESSAGE_BOX_SEALED: this session generation no longer accepts messages");
    this.paused = false;
    if (this.pending.length && this.pending[0]!.deliverAs !== item.deliverAs) this.flush();
    this.pending.push(item);
    if (item.deliverAs === "steer" || this.pending.length >= (this.options.capacity ?? MESSAGE_BOX_CAPACITY)) {
      this.flush();
      return;
    }
    this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(); }, this.options.windowMs ?? MESSAGE_BOX_WINDOW_MS);
  }

  /** Flush only while idle; a busy flush leaves all messages owned by this box. */
  flush(): void {
    this.clearTimer();
    if (this.disposed || this.paused || this.held || this.waking || !(this.options.isIdle?.() ?? true)) return;
    const first = this.pending[0];
    if (!first) return;
    const end = this.pending.findIndex((item) => item.deliverAs !== first.deliverAs);
    const batch = this.pending.splice(0, end === -1 ? this.pending.length : end);
    // A settled callback may defer the actual start; don't launch a second idle run.
    this.waking = !!this.options.isIdle;
    this.submit(batch, true);
    // Ordinary starts synchronously acquire Pi's busy guard, even if preflight later fails.
    // Only a start deferred by agent_settled still needs our local launch latch.
    if (!(this.options.isIdle?.() ?? true)) this.waking = false;
  }

  /** Append one delivery lane at its safe boundary; caller requests continuation. */
  deliverAtBoundary(deliverAs: BoxedMessage["deliverAs"]): boolean {
    if (this.disposed || this.paused || this.held) return false;
    const batch = this.pending.filter((item) => item.deliverAs === deliverAs);
    if (!batch.length) return false;
    this.pending = this.pending.filter((item) => item.deliverAs !== deliverAs);
    if (!this.pending.length) this.clearTimer();
    // Context-only append uses _pendingCustomMessages, which clearQueue cannot erase.
    // At these boundaries Pi persists it before the next request or aborted settlement.
    return this.submit(batch, false);
  }

  /** Resume on a real run, recovering uncommitted handoffs without retrying the starter. */
  beginRun(startingMessage?: { details?: unknown }): void {
    if (this.disposed) return;
    this.paused = false;
    this.waking = false;
    const startingId = startingMessage && envelopeId(startingMessage);
    const recovered: BoxedMessage[] = [];
    for (const [id, envelope] of this.submitted) {
      if (id === startingId) continue;
      recovered.push(...envelope.items);
      this.submitted.delete(id);
    }
    this.pending.unshift(...recovered);
  }

  /** Stop old wake timers after abort; a new arrival or explicit run may resume. */
  pause(): void {
    this.paused = true;
    this.waking = false;
    this.clearTimer();
  }

  /** Confirm a known envelope once, without acknowledging unrelated historical messages. */
  confirmConsumed(message: { details?: unknown }): void {
    const id = envelopeId(message);
    const envelope = id && this.submitted.get(id);
    if (!id || !envelope) return;
    this.submitted.delete(id);
    this.options.onConsumed?.(envelope.message);
  }

  private submit(items: BoxedMessage[], triggerTurn: boolean): boolean {
    const payload = agentBatchPayload(items.map((item) => item.message));
    const id = randomUUID();
    const message = { ...payload, details: { ...payload.details, [ENVELOPE_ID_KEY]: id } };
    this.submitted.set(id, { message, items });
    try {
      this.inject(message, { triggerTurn, deliverAs: items[0]!.deliverAs });
      return true;
    } catch {
      if (triggerTurn) this.waking = false;
      return false; // Never retry a possibly committed handoff automatically.
    }
  }

  private clearTimer(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }

  /**
   * Reload: seal the box and return, oldest first, every item not proven committed — unconfirmed
   * handoffs (reconcile against the active branch first) and pending or paused arrivals — as plain
   * data for the next generation's box. The ids of those messages travel inside the payloads.
   */
  takeForHandoff(): BoxHandoff {
    const items = [...[...this.submitted.values()].flatMap((envelope) => envelope.items), ...this.pending];
    const paused = this.paused;
    this.dispose();
    return { items, paused };
  }

  /**
   * Take back a previous generation's items. They are older than anything this generation received, so
   * they go first. A paused inbox stays paused until a run or a new arrival, as it would have.
   */
  restore(handoff: BoxHandoff): void {
    if (this.disposed || !handoff.items.length) return;
    this.pending.unshift(...handoff.items);
    if (handoff.paused && this.pending.length === handoff.items.length) { this.paused = true; return; }
    this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(); }, 0);
  }

  /** Accept arrivals but inject nothing (for example until the session's link to its parent is back). */
  hold(): void { this.held = true; }
  release(): void {
    if (!this.held) return;
    this.held = false;
    if (this.pending.length && !this.paused) this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(); }, 0);
  }

  /** Drop pending and unconfirmed items and refuse new arrivals during shutdown. */
  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.pending.length = 0;
    this.submitted.clear();
  }
}
