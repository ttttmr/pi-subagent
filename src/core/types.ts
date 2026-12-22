import type { RpcHandoffRecord } from "../rpc/client.ts";
import type { BridgeMessage } from "../bridge/protocol.ts";
export type AgentState = "starting" | "open" | "closing" | "stopped" | "closed" | "unknown";
export type AgentActivity = "idle" | "generating" | "tool" | "compacting" | "retrying" | "unknown";
export const AGENT_ACTIVITIES: readonly string[] = ["idle", "generating", "tool", "compacting", "retrying", "unknown"];
export const AGENT_STATES: readonly string[] = ["starting", "open", "closing", "stopped", "closed", "unknown"];
/** Activity that makes a queued message wait for the recipient's current turn to end. */
export const BUSY_ACTIVITIES: readonly AgentActivity[] = ["generating", "tool", "compacting", "retrying"];
export type StopReason = "parent_exit" | "normal" | "spawn_failed" | "close" | "unknown";
export type RuntimeFaultPhase = "process" | "protocol" | "transport" | "control" | "persistence";
export type MessageDelivery = "steer" | "followUp";
/** `accepted` is the only non-terminal state; `delivered` is authoritative and cannot be downgraded. */
export type MessageStatus = "accepted" | "delivered" | "dropped" | "failed" | "unknown";
/**
 * Why an accepted message has no read acknowledgement yet. `queued` means the recipient is
 * busy and the message waits behind its current turn; `unconfirmed` means an idle recipient
 * has not flushed it, which is worth investigating rather than waiting on.
 */
export type ReadState = "read" | "queued" | "unconfirmed" | "rejected" | "dropped" | "unknown";
/** A send receipt carries what the caller cannot already know. The echoed text
 * is omitted, and so is bookkeeping that adds nothing at return time: updatedAt
 * is re-stamped mid-send, and doneAt/completionCancelledAt/replyAlertedAt cannot be set yet. */
export interface SendResult {
  messageId: string;
  fromAgentId: string;
  toAgentId: string;
  delivery: MessageDelivery;
  status: MessageStatus;
  readState: ReadState;
  createdAt: string;
  error?: string;
  expectsReply: boolean;
  replyToMessageId?: string;
  replyWithinMs?: number;
  readAt?: string;
  /** Present only when the recipient is a peer root rather than a tree Agent. */
  peer?: { agentId: string; name?: string };
  /** Recipient snapshot for an unread tree send: shows what the message is waiting behind. */
  recipient?: RecipientSnapshot;
}
/** Bounded execution snapshot of a send's recipient, returned to ancestors only; observation, not task progress. */
export interface RecipientSnapshot {
  state: AgentState;
  activity: AgentActivity;
  /** Tool name only (e.g. "bash"); arguments stay behind agent_status / agent_read. */
  toolName?: string;
  /** How long the current state/activity has lasted when the send returned. */
  activityForMs?: number;
}
export type AgentReadType = "user" | "assistant" | "agent_message" | "tool_call" | "tool_result" | "event";

/** Bounds for the optional profile snapshot; profiles are config, not a permission boundary. */
export const AGENT_PROFILE_NAME_MAX = 256;
export const AGENT_PROFILE_PROMPT_MAX = 32_768;
export const AGENT_THINKING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Keep externally supplied runtime errors inside the persisted record's decode bound. */
export const RUNTIME_FAULT_CODE_MAX = 256;
export const RUNTIME_FAULT_MESSAGE_MAX = 2048;

/** Byte-safe truncation for text that crosses process/session boundaries. */
export function boundedText(value: unknown, max: number, fallback = "unspecified"): string {
  const text = String(value ?? fallback).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  let result = Buffer.from(text || fallback, "utf8").subarray(0, max).toString("utf8").trimEnd();
  while (result && Buffer.byteLength(result, "utf8") > max) result = result.slice(0, -1).trimEnd();
  return result || fallback;
}

/** Sends wait this long for the recipient session to flush the message; an in-window
 * read is returned inline, a later read confirms via the delivered event plus a receipt. */
export const READ_CONFIRM_TIMEOUT_MS = 5_000;

/** Bounds for a requested reply timeout `replyWithinMs`; the sender chooses the
 * policy and the system never guesses from Agent activity. */
export const REPLY_WITHIN_MIN_MS = 60_000;
export const REPLY_WITHIN_MAX_MS = 86_400_000;
/** A requested reply defaults to 20 minutes when no timeout is supplied. */
export const DEFAULT_REPLY_WITHIN_MS = 1_200_000;

/** Interrupt waits for the child to become idle, which includes draining its queue. */
export const ABORT_TIMEOUT_MS = 120_000;

/** A bridge request that waits on an interrupt must outlast the interrupt's own drain budget. */
export const BRIDGE_REQUEST_TIMEOUT_MS = 30_000;
/** Child-extension command the root sends over RPC to propagate its reload. */
export const CHILD_RELOAD_COMMAND = "pi-subagent-reload";
/** Notify text prefix a child uses to report a failed reload; the root records it as a runtime fault. */
export const CHILD_RELOAD_FAILED_PREFIX = "PI_SUBAGENT_RELOAD_FAILED:";
export const BRIDGE_INTERRUPT_TIMEOUT_MS = ABORT_TIMEOUT_MS + 30_000;

/** Receiver-side coalescing: one flush window puts a burst into a single turn. */
export const MESSAGE_BOX_WINDOW_MS = 200;
export const MESSAGE_BOX_CAPACITY = 8;

/** Frozen at creation from a compatible profile file; `prompt` is appended to the child system prompt. */
export interface AgentProfileSnapshot {
  name: string;
  prompt?: string;
}

/** Immutable fork source; these identifiers grant no authority over the historical tree. */
export interface AgentForkSource {
  agentId: string;
  sessionFile: string;
  entryId?: string;
}

/** Persistent identity/configuration; activity is observation, never business success. */
export interface AgentRecord {
  agentId: string;
  name: string;
  parentAgentId: string | null;
  rootSessionId: string;
  childSessionFile: string;
  cwd: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  profile?: AgentProfileSnapshot;
  fork?: AgentForkSource;
  state: AgentState;
  activity: AgentActivity;
  /** Start of the current lifecycle/activity observation, not the last metadata write. */
  activitySince?: string;
  currentTool?: string;
  stopReason?: StopReason;
  /** Reason of the most recent settled turn that ended with a model/provider error. */
  lastTurnError?: { error: string; observedAt: string };
  /** Most recent deterministic runtime/protocol fault; it does not imply business failure. */
  lastRuntimeFault?: RuntimeFault;
  createdAt: string;
  updatedAt: string;
  lastObservation?: RuntimeObservation;
  closedAt?: string;
}

/** Socket address key of a peer root; also the only part of a path a frame may supply. */
export const PEER_ROOT_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
/**
 * Characters that can break the line structure of a coordination envelope. An identifier that carries one is
 * rejected rather than cleaned: sanitizing an ID would turn it into a different ID and break correlation.
 */
export const ENVELOPE_UNSAFE_PATTERN = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
export const PEER_NAME_MAX = 256;
export const PEER_CWD_MAX = 4096;

/**
 * The other end of a cross-root message. A peer root is not an AgentRecord: it never joins
 * the tree. `direction` is set by local code only and is never taken from the network.
 */
export interface MessagePeer {
  /** Durable logical identity of the peer root. */
  agentId: string;
  /** Socket address key; never derived from agentId. */
  rootSessionId: string;
  /** Self-claimed by the peer and sanitized; not authenticated. */
  name?: string;
  cwd?: string;
  direction: "outbound" | "inbound";
}

/** Acceptance and context delivery are separate; neither implies execution success. */
export interface MessageRecord {
  messageId: string;
  fromAgentId: string;
  toAgentId: string;
  text: string;
  delivery: MessageDelivery;
  status: MessageStatus;
  createdAt: string;
  updatedAt: string;
  error?: string;
  /** Internal compatibility marker for v2 edge-watchdog records; omitted from new writes. */
  legacyWatchdog?: boolean;
  /** Present only for a cross-root message; exactly one endpoint is then the local root. */
  peer?: MessagePeer;
  /** Whether the sender requests a correlated reply. */
  expectsReply: boolean;
  /** The request message this message completes; progress reports omit the field. */
  replyToMessageId?: string;
  /** Reply bound in ms from `createdAt`; defaulted to DEFAULT_REPLY_WITHIN_MS when expectsReply is true. */
  replyWithinMs?: number;
  /** When the recipient's delivered event landed; distinct from updatedAt, which later writes overwrite. */
  readAt?: string;
  /** When a reply after readAt discharged the bound. */
  doneAt?: string;
  /** When an explicit close cancelled the sender-owned completion expectation. */
  completionCancelledAt?: string;
  /** The absolute time by which the correlated reply is expected; each alert advances it. */
  replyDueAt?: string;
  /** When the most recent overdue reply alert was delivered. */
  replyAlertedAt?: string;
  /** Number of automatic overdue reply alerts for this message. */
  replyAlertCount?: number;
}

export interface RuntimeObservation {
  pid?: number;
  connectionId?: string;
  sessionFile?: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  observedAt: string;
}

export interface RuntimeFault {
  code: string;
  phase: RuntimeFaultPhase;
  message: string;
  observedAt: string;
}

/** Process exit evidence retained long enough to explain an unexpected child exit. */
export interface RuntimeExitDiagnostics {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RuntimeFaultReceipt {
  toAgentId: string;
  childAgentId: string;
  childName?: string;
  code: string;
  phase: RuntimeFaultPhase;
  message: string;
  observedAt: string;
}

/** Behavior-policy alert: a delegated message exceeded its completion bound. Diagnostic only. */
export interface WatchdogAlertReceipt {
  /** Alert recipient: the message sender that set the bound. */
  toAgentId: string;
  /** The watched recipient that did not reply in time. */
  childAgentId: string;
  childName?: string;
  alertKind: "overdue";
  /** Bounded human-readable explanation with evidence. */
  message: string;
  /** Which automatic renewal this alert represents, starting at one. */
  alertCount?: number;
  messageId: string;
  replyDueAt: string;
  waitedMs: number;
  readAt?: string;
  activity?: AgentActivity;
  agentState?: AgentState;
  observedAt: string;
}

export type RuntimeLifecycleEvent =
  | { type: "public_text"; delta: string }
  | { type: "exit"; reason: StopReason; observation: RuntimeObservation; diagnostics?: RuntimeExitDiagnostics }
  | { type: "delivered"; messageId: string; observation: RuntimeObservation }
  | { type: "activity"; activity: AgentActivity; toolName?: string; observation: RuntimeObservation }
  | { type: "settled"; observation: RuntimeObservation }
  | { type: "turn_error"; error: string; observation: RuntimeObservation }
  | { type: "runtime_fault"; fault: RuntimeFault; observation: RuntimeObservation };

export interface RuntimeAbortResult {
  accepted: boolean;
  observedAt: string;
  error?: string;
}

/** New records use v2; legacy v1 records are decoded only by the native reader. */
export interface StateEnvelope<T = unknown> {
  version: 2;
  kind: "pi-subagent-state";
  rootSessionId: string;
  sequence: number;
  recordType: "agent" | "message" | "receipt" | "diagnostic";
  data: T;
}

export interface NativeEntry {
  type: string;
  customType?: string;
  data?: unknown;
  details?: unknown;
  message?: unknown;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
}

export interface PersistenceStatus {
  ready: boolean;
  reason: "ready" | "not_persisted" | "missing_session_file" | "native_buffer_gate" | "unknown";
}

export interface NativeStatePort {
  readonly rootSessionId: string;
  readEntries(): readonly NativeEntry[];
  append<T>(recordType: StateEnvelope<T>["recordType"], data: T, sequence: number): { accepted: true; entryId?: string };
  persistenceStatus(): PersistenceStatus;
}

export interface IdFactory { next(prefix: string): string }
export interface Clock { now(): string }

export interface AgentCreateInput {
  agentId?: string;
  name: string;
  parentAgentId: string | null;
  childSessionFile: string;
  cwd: string;
  model?: { provider: string; id: string };
  thinkingLevel?: string;
  profile?: AgentProfileSnapshot;
  fork?: AgentForkSource;
}

/** Strict-descendant configuration request; omitted fields remain unchanged. */
export interface AgentConfigureInput {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

export interface SendInput {
  messageId?: string;
  fromAgentId: string;
  toAgentId: string;
  text: string;
  delivery?: MessageDelivery;
  /** Ask the recipient for a correlated reply; omitted means ordinary notification/progress. */
  expectsReply?: boolean;
  /** Complete a prior request with this message; progress reports omit the field. */
  replyToMessageId?: string;
  /** Reply bound in ms; defaults to DEFAULT_REPLY_WITHIN_MS when expectsReply is true. */
  replyWithinMs?: number;
}

/** A local root sending to a peer root. The peer is described, never registered as an Agent. */
export interface PeerOutboundInput extends Omit<SendInput, "toAgentId"> {
  peer: Omit<MessagePeer, "direction">;
}

/** Immutable sender-supplied fields of a cross-root message; the receiver owns every local state field. */
export interface PeerInboundInput {
  messageId: string;
  fromAgentId: string;
  fromRootSessionId: string;
  fromName?: string;
  fromCwd?: string;
  toAgentId: string;
  text: string;
  delivery: MessageDelivery;
  createdAt: string;
  expectsReply: boolean;
  replyWithinMs?: number;
  replyToMessageId?: string;
}

/** Plain data that carries one live child across a root reload. */
export interface AgentRuntimeHandoff {
  agentId: string;
  connectionId: string;
  secret: string;
  rpc: RpcHandoffRecord;
  /** A model error seen on agent_end whose agent_settled had not arrived yet. */
  pendingTurnError?: string;
  /** Root-to-child frames the bridge was holding because the child was mid-way through its own reload. */
  queuedFrames?: BridgeMessage[];
  /**
   * Message ids the runtime still tracked for a read confirmation, including ones whose queue ack timed out
   * (recorded unknown): a late read still upgrades them.
   */
  awaitingRead?: string[];
}

export interface AgentRuntime {
  start(agent: AgentRecord): Promise<RuntimeObservation>;
  /** Release a live process to the next code generation as plain data; absent when it cannot be handed off. */
  detach?(agent: AgentRecord): Promise<AgentRuntimeHandoff>;
  /** The process this runtime owns, for the pending-exit ledger when its exit is not confirmed. */
  pendingExit?(): { pid: number; processIdentity: string; fifoIn?: string; fifoOut?: string } | undefined;
  /** Whether `detach` can succeed now; checked for every child before any is released. */
  canDetach?(agent: AgentRecord): boolean;
  /** Ask a live child to reload its own extensions after the root reloaded. */
  requestReload?(agent: AgentRecord): Promise<void>;
  /** Apply model/thinking changes to an already-open native runtime and read back actual values. */
  configure?(agent: AgentRecord, input: AgentConfigureInput): Promise<RuntimeObservation>;
  /** `delivered` means queued at the recipient; `readConfirmed: false` defers the
   * read acknowledgement to the delivered lifecycle event. */
  send(agent: AgentRecord, message: MessageRecord): Promise<{ delivered: boolean; readConfirmed?: boolean; observation?: RuntimeObservation; error?: string }>;
  abort(agent: AgentRecord): Promise<RuntimeAbortResult>;
  close(agent: AgentRecord): Promise<{ exited: boolean; code?: number; signal?: string; observedAt: string }>;
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void): () => void;
  /** Best-effort terminal outcome pushed into the sender's own session; it wakes the
   * sender, so it is only sent for outcomes the synchronous send could not return. */
  deliverOutcomeReceipt?(receipt: OutcomeReceipt): void;
  /** Best-effort error turn-end notification pushed into the parent's own session; it
   * wakes the parent, so a child that died mid-report never waits for input alone. */
  deliverTurnError?(receipt: TurnErrorReceipt): void;
  /** Best-effort deterministic runtime/protocol fault pushed into the parent's session. */
  deliverRuntimeFault?(receipt: RuntimeFaultReceipt): void;
  /** Best-effort behavior-policy alert pushed into the message sender's session. */
  deliverWatchdogAlert?(receipt: WatchdogAlertReceipt): void;
  /** Best-effort peer-restart notification pushed into each waiting sender's session. */
  deliverPeerResumed?(receipt: PeerResumedReceipt): void;
}

/** One settled child turn that ended with a model/provider error, addressed to the parent's own session. */
export interface TurnErrorReceipt {
  /** Parent Agent ID; the notification is injected into this Agent's session. */
  toAgentId: string;
  childAgentId: string;
  childName?: string;
  error: string;
  observedAt: string;
}

/** One terminal outcome for one message, addressed to the sender's own session. */
export interface OutcomeReceipt {
  /** Sender Agent ID; the receipt is injected into this Agent's session. */
  toAgentId: string;
  /** Other endpoint: the reader after delivery, or the recipient that dropped/failed. */
  peerAgentId: string;
  /** Display names for the same two endpoints, so the receipt card reads like an arrival. */
  senderName?: string;
  peerName?: string;
  messageId: string;
  outcome: Extract<MessageStatus, "delivered" | "dropped">;
  observedAt: string;
  error?: string;
}

/** A peer root that restarted announces itself to senders it still owes expectsReply replies. */
export interface PeerResumedReceipt {
  /** Local sender (usually the root) to wake with the notification. */
  toAgentId: string;
  /** The peer's identities as recorded on the outbound records (stable across restart). */
  peerAgentId: string;
  peerRootSessionId: string;
  peerName?: string;
  peerCwd?: string;
  /** Outbound messageIds the peer still owes a reply to (it sent us this list). */
  pendingMessageIds: string[];
  observedAt: string;
}

export interface RuntimeFactory { create(agent: AgentRecord): AgentRuntime }
