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

/** Shared read-only deadline projection for scheduling and UI countdowns. */
export function messageReplyDeadline(message: MessageRecord): number | undefined {
  // The expectation belongs to the sender: an inbound peer mirror is never timed on the receiving side.
  if (message.peer?.direction === "inbound") return;
  if (!message.expectsReply || message.replyWithinMs === undefined || message.doneAt !== undefined || message.completionCancelledAt !== undefined || message.status === "dropped" || message.status === "failed") return;
  const due = message.replyDueAt ? Date.parse(message.replyDueAt) : Date.parse(message.replyAlertedAt ?? message.createdAt) + message.replyWithinMs;
  return Number.isFinite(due) ? due : undefined;
}

export function watchdogRequests(messages: Iterable<MessageRecord>): MessageRecord[] {
  const latestLegacy = new Map<string, MessageRecord>();
  const current: MessageRecord[] = [];
  for (const message of messages) {
    if (message.legacyWatchdog) latestLegacy.set(JSON.stringify([message.fromAgentId, message.toAgentId]), message);
    else current.push(message);
  }
  return [...current, ...latestLegacy.values()];
}

/** Project live reply requests once, preserving legacy supersession and sender-owned deadlines. */
export function pendingReplyRequests(messages: Iterable<MessageRecord>): Array<{ message: MessageRecord; dueAt: number }> {
  return watchdogRequests(messages).flatMap((message) => {
    const dueAt = messageReplyDeadline(message);
    return dueAt === undefined ? [] : [{ message, dueAt }];
  });
}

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
    const dueAt = messageReplyDeadline(message);
    if (dueAt === undefined) return;
    const delay = Math.max(0, dueAt - this.scheduler.now());
    let handle: unknown;
    handle = this.scheduler.schedule(() => {
      const active = this.timers.get(message.messageId);
      if (!active || active.handle !== handle) return;
      this.timers.delete(message.messageId);
      void this.onReplyDue(message.messageId);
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
    for (const message of watchdogRequests(messages)) this.arm(message);
  }

  dispose(): void {
    for (const active of this.timers.values()) this.scheduler.cancel(active.handle);
    this.timers.clear();
  }
}
