/** Sliding-window counter; `now` is injectable so tests control time. */
export class SlidingWindowLimiter {
  private hits: number[] = [];
  constructor(private readonly max: number, private readonly windowMs: number, private readonly now: () => number = Date.now) {}
  /** Records a hit and returns whether it fits; a refused hit is not recorded. */
  allow(): boolean {
    const cutoff = this.now() - this.windowMs;
    this.hits = this.hits.filter((time) => time > cutoff);
    if (this.hits.length >= this.max) return false;
    this.hits.push(this.now());
    return true;
  }
  /** True when no recent hits remain, so an idle limiter can be forgotten. */
  idle(): boolean { const cutoff = this.now() - this.windowMs; return this.hits.every((time) => time <= cutoff); }
}

export const PEER_SENDER_LIMIT_PER_MINUTE = 20;
export const PEER_GLOBAL_LIMIT_PER_MINUTE = 60;
/** Bounds the per-sender table: claimed identities are forgeable, so it must not grow without limit. */
const MAX_TRACKED_SENDERS = 256;

/** Per claimed sender plus a global cap: claimed identities can be forged, so the global cap is the backstop. */
export class PeerRateLimiter {
  private readonly senders = new Map<string, SlidingWindowLimiter>();
  private readonly global: SlidingWindowLimiter;
  constructor(private readonly perSender = PEER_SENDER_LIMIT_PER_MINUTE, globalMax = PEER_GLOBAL_LIMIT_PER_MINUTE, private readonly windowMs = 60_000, private readonly now: () => number = Date.now) {
    this.global = new SlidingWindowLimiter(globalMax, windowMs, now);
  }
  allow(senderId: string): boolean {
    if (this.senders.size >= MAX_TRACKED_SENDERS) for (const [key, limiter] of this.senders) if (limiter.idle()) this.senders.delete(key);
    let limiter = this.senders.get(senderId);
    if (!limiter) {
      // Table full of active senders: refuse rather than grow.
      if (this.senders.size >= MAX_TRACKED_SENDERS) return false;
      limiter = new SlidingWindowLimiter(this.perSender, this.windowMs, this.now);
      this.senders.set(senderId, limiter);
    }
    if (!limiter.allow()) return false;
    // The sender hit is already recorded; a global refusal still counts against that sender, which is intended.
    return this.global.allow();
  }
}
