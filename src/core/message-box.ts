import { agentBatchPayload, type AgentMessagePayload } from "./message-batch.ts";
import { MESSAGE_BOX_CAPACITY, MESSAGE_BOX_WINDOW_MS } from "./types.ts";

/** One inbound injection: the pi.sendMessage message plus its delivery mode. */
export interface BoxedMessage {
  message: AgentMessagePayload;
  deliverAs: "steer" | "followUp";
}

export interface MessageBoxOptions {
  /** Coalescing window; the first enqueue starts it and bounds batch latency. */
  windowMs?: number;
  /** Immediate flush at this size, so a burst never waits out the window. */
  capacity?: number;
}

type InjectFn = (
  message: BoxedMessage["message"],
  options: { triggerTurn: boolean; deliverAs: "steer" | "followUp" },
) => void;

/**
 * Receiver-side last-mile cache. Every inbound message that would be injected into this
 * session is buffered briefly and flushed as one batch, so a burst lands inside a single
 * turn instead of waking the agent once per notification. Senders never see the box:
 * enqueue is acceptance; only native consumption of the envelope confirms delivery.
 *
 * Flush fires on the first enqueue's window expiry (bounded latency), at capacity, or
 * immediately for a steer — its semantics are "reach the current turn now", so holding
 * it would miss the boundary it was aimed at. Different delivery modes never share an
 * envelope. Every envelope uses triggerTurn:true: false appends to history without
 * entering the active model context or emitting extension consumption events.
 */
export class MessageBox {
  private pending: BoxedMessage[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly inject: InjectFn, private readonly options: MessageBoxOptions = {}) {}

  get size(): number { return this.pending.length; }
  /** True after dispose: enqueue would silently drop, so a caller that must not report false acceptance checks this first. */
  get sealed(): boolean { return this.disposed; }

  enqueue(item: BoxedMessage): void {
    // A disposed box stays sealed: shutdown paths may still see a trailing notification
    // race in, and it must drop instead of re-arming a session that is going away.
    if (this.disposed) return;
    if (this.pending.length && this.pending[0]!.deliverAs !== item.deliverAs) this.flush();
    this.pending.push(item);
    if (item.deliverAs === "steer" || this.pending.length >= (this.options.capacity ?? MESSAGE_BOX_CAPACITY)) {
      this.flush();
      return;
    }
    // The window runs from the first buffered item, so a sustained stream cannot defer
    // delivery forever; the capacity bound above is the other half of that contract.
    this.timer ??= setTimeout(() => { this.timer = undefined; this.flush(); }, this.options.windowMs ?? MESSAGE_BOX_WINDOW_MS);
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    const batch = this.pending.splice(0);
    if (!batch.length) return;
    try { this.inject(agentBatchPayload(batch.map((item) => item.message)), { triggerTurn: true, deliverAs: batch[0]!.deliverAs }); }
    catch { /* No acknowledgement on failure; never retry a possibly consumed envelope. */ }
  }

  /** Drop pending items without injecting and refuse new ones; for shutdown paths. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.pending.length = 0;
  }
}
