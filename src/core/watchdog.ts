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

export function watchdogKey(message: Pick<MessageRecord, "fromAgentId" | "toAgentId">): string {
  return JSON.stringify([message.fromAgentId, message.toAgentId]);
}

interface ActiveWatchdog {
  messageId: string;
  handle: unknown;
}

/**
 * One renewable completion watchdog per directed sender→recipient edge. A new
 * message on the same edge replaces the previous watchdog; different senders
 * keep independent timers even when they target the same Agent.
 */
export class MessageDeadlineWatchdog {
  private readonly timers = new Map<string, ActiveWatchdog>();
  constructor(
    private readonly scheduler: DeadlineScheduler,
    private readonly onDeadline: (messageId: string) => void,
    private readonly eligible: (message: MessageRecord) => boolean = () => true,
  ) {}

  /** Arm or replace the edge watchdog for one live message. */
  arm(message: MessageRecord): void {
    const key = watchdogKey(message);
    this.disarmKey(key);
    if (!this.eligible(message)) return;
    if (message.doneWithinMs === undefined || message.doneAt !== undefined || message.completionCancelledAt !== undefined) return;
    if (message.status === "dropped" || message.status === "failed") return;
    // Records written by the previous one-shot implementation have an alert
    // timestamp but no next deadline; resume that edge one full period after
    // its last alert instead of immediately replaying the old expiry.
    const deadlineBase = message.deadlineAt ?? message.deadlineAlertedAt ?? message.createdAt;
    const derivedDeadline = Date.parse(deadlineBase) + message.doneWithinMs;
    const deadline = Date.parse(message.deadlineAt ?? new Date(derivedDeadline).toISOString());
    const delay = Math.max(0, deadline - this.scheduler.now());
    const handle = this.scheduler.schedule(() => {
      const active = this.timers.get(key);
      if (!active || active.messageId !== message.messageId) return;
      this.timers.delete(key);
      this.onDeadline(message.messageId);
    }, delay);
    this.timers.set(key, { messageId: message.messageId, handle });
  }

  /** Disarm whichever edge currently owns this message. */
  disarm(messageId: string): void {
    for (const [key, active] of this.timers) {
      if (active.messageId !== messageId) continue;
      this.scheduler.cancel(active.handle);
      this.timers.delete(key);
    }
  }

  private disarmKey(key: string): void {
    const active = this.timers.get(key);
    if (active === undefined) return;
    this.scheduler.cancel(active.handle);
    this.timers.delete(key);
  }

  armed(messageId: string): boolean {
    return [...this.timers.values()].some((active) => active.messageId === messageId);
  }

  /**
   * Restore one watchdog per directed edge. Map insertion order is the native
   * append order, so the last message on an edge is the one that supersedes
   * earlier messages, including when timestamps share the same millisecond.
   */
  restore(messages: Iterable<MessageRecord>): void {
    this.dispose();
    const latest = new Map<string, MessageRecord>();
    for (const message of messages) latest.set(watchdogKey(message), message);
    for (const message of latest.values()) this.arm(message);
  }

  dispose(): void {
    for (const active of this.timers.values()) this.scheduler.cancel(active.handle);
    this.timers.clear();
  }
}
