import type { AgentActivity, MessageRecord } from "../core/types.ts";
import type { PeerTransport } from "./protocol.ts";
import type { PeerRateLimiter } from "./rate-limit.ts";

/** Receipt retries run only while the process lives: first try now, then back off. */
export const PEER_RECEIPT_RETRY_MS: readonly number[] = [0, 2_000, 10_000, 60_000];

/** Everything the manager needs from the outside world to talk to peer roots. */
export interface PeerEndpoint {
  transport: PeerTransport;
  /** Local root identity as peers see it. `rootSessionId` is the socket key peers connect back to. */
  local(): { agentId: string; rootSessionId: string; name?: string; cwd?: string };
  /** Put an accepted inbound message into the local root session. Must throw when it cannot. */
  enqueueInbound(message: MessageRecord): void;
  /** Root activity reported in acks so the sender can tell busy from idle. */
  activity(): AgentActivity | undefined;
  /** Admission gate: undefined admits; otherwise a PEER_* code and reason (shutting down, disabled, ...). */
  admit(): string | undefined;
  limiter?: PeerRateLimiter;
  /** Read-acknowledgement window for a send; defaults to READ_CONFIRM_TIMEOUT_MS. */
  readConfirmTimeoutMs?: number;
  /** Receipt retry schedule override (tests). */
  receiptRetryMs?: readonly number[];
  /**
   * Probe whether the named peer is currently reachable and accepting messages. The reply watchdog
   * consults this before renewing an alert: the bound always renews, but the alert is held back
   * while the peer is offline — it resumes on the next cycle after the peer comes back.
   */
  isOnline(agentId: string): Promise<boolean>;
}
