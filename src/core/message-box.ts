import { MESSAGE_BOX_CAPACITY, MESSAGE_BOX_WINDOW_MS } from "./types.ts";

/** One inbound injection: the pi.sendMessage message plus its delivery mode. */
export interface BoxedMessage {
  message: { customType: string; content: string; display: boolean; details?: Record<string, unknown> };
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
 * enqueue is the acceptance point, flush is the delivery point.
 *
 * Flush fires on the first enqueue's window expiry (bounded latency), at capacity, or
 * immediately for a steer — its semantics are "reach the current turn now", so holding
 * it would miss the boundary it was aimed at and the pending batch rides along anyway.
 * Only the last message of a batch carries triggerTurn: idle recipients get exactly one
 * turn for the whole batch; busy recipients queue everything behind the current turn
 * either way.
 */
export class MessageBox {
  private pending: BoxedMessage[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private disposed = false;

  constructor(private readonly inject: InjectFn, private readonly options: MessageBoxOptions = {}) {}

  get size(): number { return this.pending.length; }

  enqueue(item: BoxedMessage): void {
    // A disposed box stays sealed: shutdown paths may still see a trailing notification
    // race in, and it must drop instead of re-arming a session that is going away.
    if (this.disposed) return;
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
    for (let index = 0; index < batch.length; index++) {
      const item = batch[index]!;
      // Per-message deliverAs is preserved; only the last item wakes a turn so an idle
      // recipient sees the whole batch in that one turn.
      try { this.inject(item.message, { triggerTurn: index === batch.length - 1, deliverAs: item.deliverAs }); }
      catch { /* injections are best-effort; a failed item does not sink the batch */ }
    }
  }

  /** Drop pending items without injecting and refuse new ones; for shutdown paths. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.pending.length = 0;
  }
}
