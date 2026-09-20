import type { MessageRecord } from "./types.ts";

/** Injectable clock + timer seam so tests drive deadlines with a manual scheduler. */
export interface DeadlineScheduler {
  now(): number;
  schedule(fn: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export const systemDeadlineScheduler: DeadlineScheduler = {
  now: () => Date.now(),
  // Deadline timers must not hold the process open: a session shutdown exits
  // regardless, and restore re-arms whatever persisted bounds remain.
  schedule: (fn, delayMs) => { const timer = setTimeout(fn, delayMs); timer.unref?.(); return timer; },
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Per-message completion deadlines. Each armed message fires once at
 * `createdAt + doneWithinMs`; the manager decides satisfaction (read + settle)
 * and disarms. The watchdog never acts on agents — it only reports expiry.
 */
export class MessageDeadlineWatchdog {
  private readonly timers = new Map<string, unknown>();
  constructor(private readonly scheduler: DeadlineScheduler, private readonly onDeadline: (messageId: string) => void) {}

  /** Arm the deadline for one message. No-op without a bound, once finished/cancelled/alerted, or on a terminal outcome. */
  arm(message: MessageRecord): void {
    if (message.doneWithinMs === undefined || message.doneAt !== undefined || message.completionCancelledAt !== undefined || message.deadlineAlertedAt !== undefined) return;
    if (message.status === "dropped" || message.status === "failed") return;
    this.disarm(message.messageId);
    const deadline = Date.parse(message.createdAt) + message.doneWithinMs;
    const delay = Math.max(0, deadline - this.scheduler.now());
    const handle = this.scheduler.schedule(() => {
      this.timers.delete(message.messageId);
      this.onDeadline(message.messageId);
    }, delay);
    this.timers.set(message.messageId, handle);
  }

  disarm(messageId: string): void {
    const handle = this.timers.get(messageId);
    if (handle !== undefined) { this.scheduler.cancel(handle); this.timers.delete(messageId); }
  }

  armed(messageId: string): boolean { return this.timers.has(messageId); }

  /** Re-arm persisted bounds after a restore: unexpired wait their remainder, expired fire once. */
  restore(messages: Iterable<MessageRecord>): void {
    for (const message of messages) this.arm(message);
  }

  dispose(): void { for (const messageId of [...this.timers.keys()]) this.disarm(messageId); }
}
