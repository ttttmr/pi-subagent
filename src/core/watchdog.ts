import type { MessageRecord } from "./types.ts";

/** Injectable clock + timer seam so tests drive deadlines with a manual scheduler. */
export interface DeadlineScheduler {
  now(): number;
  schedule(fn: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export const systemDeadlineScheduler: DeadlineScheduler = {
  now: () => Date.now(),
  // Deadline timers must not hold the process open: restore re-arms whatever
  // persisted bounds remain when the next session starts.
  schedule: (fn, delayMs) => { const timer = setTimeout(fn, delayMs); timer.unref?.(); return timer; },
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface ActiveWatchdog {
  handle: unknown;
}

/**
 * One renewable reply watchdog per request message. Progress messages do not
 * arm a timer; a correlated reply disarms exactly the request it names.
 */
export class MessageDeadlineWatchdog {
  private readonly timers = new Map<string, ActiveWatchdog>();
  constructor(private readonly scheduler: DeadlineScheduler, private readonly onReplyDue: (messageId: string) => void) {}

  /** Arm the request's watchdog when it explicitly expects a reply. */
  arm(message: MessageRecord): void {
    this.disarm(message.messageId);
    if (!message.expectsReply || message.replyWithinMs === undefined || message.doneAt !== undefined || message.completionCancelledAt !== undefined) return;
    if (message.status === "dropped" || message.status === "failed") return;
    // Records from the previous one-shot implementation may have an alert
    // timestamp but no next deadline; resume them one full period after it.
    const dueBase = message.replyDueAt ?? message.replyAlertedAt ?? message.createdAt;
    const derivedDue = Date.parse(dueBase) + message.replyWithinMs;
    const dueAt = Date.parse(message.replyDueAt ?? new Date(derivedDue).toISOString());
    const delay = Math.max(0, dueAt - this.scheduler.now());
    let handle: unknown;
    handle = this.scheduler.schedule(() => {
      const active = this.timers.get(message.messageId);
      if (!active || active.handle !== handle) return;
      this.timers.delete(message.messageId);
      this.onReplyDue(message.messageId);
    }, delay);
    this.timers.set(message.messageId, { handle });
  }

  disarm(messageId: string): void {
    const active = this.timers.get(messageId);
    if (active === undefined) return;
    this.scheduler.cancel(active.handle);
    this.timers.delete(messageId);
  }

  armed(messageId: string): boolean { return this.timers.has(messageId); }

  /** Restore every new request independently. Legacy v2 records came from one
   * edge-wide watchdog, so retain only the last legacy record on each edge and
   * keep new message-ID requests independent. */
  restore(messages: Iterable<MessageRecord>): void {
    this.dispose();
    const latestLegacy = new Map<string, MessageRecord>();
    const current = [] as MessageRecord[];
    for (const message of messages) {
      if (message.legacyWatchdog) latestLegacy.set(JSON.stringify([message.fromAgentId, message.toAgentId]), message);
      else current.push(message);
    }
    current.push(...latestLegacy.values());
    for (const message of current) this.arm(message);
  }

  dispose(): void {
    for (const active of this.timers.values()) this.scheduler.cancel(active.handle);
    this.timers.clear();
  }
}
