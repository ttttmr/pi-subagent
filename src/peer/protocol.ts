import { encodeJsonl } from "../rpc/line-codec.ts";
import { AGENT_ACTIVITIES, ENVELOPE_UNSAFE_PATTERN, PEER_CWD_MAX, PEER_NAME_MAX, PEER_ROOT_SESSION_ID_PATTERN, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS } from "../core/types.ts";
import type { AgentActivity, MessageDelivery, MessageStatus } from "../core/types.ts";

/** Peer frames share the bridge socket and its 1 MiB frame bound. */
export const MAX_PEER_LINE_BYTES = 1024 * 1024;
/** A peer connection carries one request and one response, then closes. */
export const PEER_REQUEST_TIMEOUT_MS = 5_000;

export interface PeerInfoFrame { type: "peer_info" }
export interface PeerInfoResultFrame {
  type: "peer_info_result";
  agentId: string;
  rootSessionId: string;
  name?: string;
  cwd?: string;
  pid: number;
  /** True when a `peer_message` sent now could be accepted. */
  ready: boolean;
  activity?: AgentActivity;
  model?: { provider: string; id: string };
}
/** Immutable sender input only: no status, readAt or other receiver-owned state travels. */
export interface PeerMessageFrame {
  type: "peer_message";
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
export interface PeerAckFrame {
  type: "peer_ack";
  messageId: string;
  result: "accepted" | "rejected";
  /** Known state of a repeated message; absent on a first acceptance. */
  status?: MessageStatus;
  readAt?: string;
  /** Receiver activity, so the sender can tell a busy recipient from an idle one. */
  activity?: AgentActivity;
  error?: string;
}
/** Receiver → sender: the receiver's session read the message. */
export interface PeerDeliveredFrame {
  type: "peer_delivered";
  messageId: string;
  readerAgentId: string;
  readerRootSessionId: string;
  /** The original sender, which must match the local outbound record. */
  toAgentId: string;
  readAt: string;
}
/** Receiver → sender: the receiver ended before reading the message. */
export interface PeerDroppedFrame {
  type: "peer_dropped";
  messageId: string;
  readerAgentId: string;
  readerRootSessionId: string;
  toAgentId: string;
  observedAt: string;
  error?: string;
}
/**
 * Receiver → sender (after a restart): the receiver has come back online and still owes replies to
 * these earlier inbound expectsReply requests. `pendingMessageIds` is the evidence — each ID is an
 * unforgeable reference to a message the sender already owns. `readerAgentId`/`readerRootSessionId`
 * are the peer's identities as recorded on those outbound records (stable across restart).
 */
export interface PeerResumedFrame {
  type: "peer_resumed";
  /** Identifier for the ack round-trip; not tied to a business messageId. */
  messageId: string;
  readerAgentId: string;
  readerRootSessionId: string;
  toAgentId: string;
  pendingMessageIds: string[];
  observedAt: string;
  peerName?: string;
  peerCwd?: string;
}

export type PeerRequestFrame = PeerInfoFrame | PeerMessageFrame | PeerDeliveredFrame | PeerDroppedFrame | PeerResumedFrame;
export type PeerResponseFrame = PeerInfoResultFrame | PeerAckFrame;
export type PeerFrame = PeerRequestFrame | PeerResponseFrame;

/** Why a peer request produced no ack; the sender maps these to failed vs unknown. */
export class PeerTransportError extends Error {
  constructor(readonly kind: "offline" | "timeout" | "invalid", message: string) {
    super(`PEER_${kind.toUpperCase()}: ${message}`);
    this.name = "PeerTransportError";
  }
}

/** The manager's only view of the network; tests inject a fake. */
export interface PeerTransport {
  message(peer: { agentId: string; rootSessionId: string }, frame: PeerMessageFrame): Promise<PeerAckFrame>;
  delivered(peer: { agentId: string; rootSessionId: string }, frame: PeerDeliveredFrame): Promise<PeerAckFrame>;
  dropped(peer: { agentId: string; rootSessionId: string }, frame: PeerDroppedFrame): Promise<PeerAckFrame>;
  resumed(peer: { agentId: string; rootSessionId: string }, frame: PeerResumedFrame): Promise<PeerAckFrame>;
}

export function encodePeerFrame(frame: PeerFrame): string { return encodeJsonl(frame, { maxLineBytes: MAX_PEER_LINE_BYTES }); }

const REQUEST_TYPES = ["peer_info", "peer_message", "peer_delivered", "peer_dropped", "peer_resumed"] as const;

/** True when the value is shaped like a peer request type; does not validate the rest. */
export function isPeerRequestType(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const type: unknown = (value as { type?: unknown }).type;
  return typeof type === "string" && (REQUEST_TYPES as readonly string[]).includes(type);
}

/** Strict whitelist: exactly the listed keys, no unknown fields. */
function shape(item: Record<string, unknown>, required: readonly string[], optional: readonly string[]): boolean {
  const allowed = new Set([...required, ...optional]);
  return Object.keys(item).every((key) => allowed.has(key)) && required.every((key) => item[key] !== undefined);
}
const text = (value: unknown, max = 65_536): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= max;
/** Identifiers are copied verbatim into model-visible envelopes: reject, never clean, anything that could break a line. */
const id = (value: unknown): value is string => text(value, 256) && !ENVELOPE_UNSAFE_PATTERN.test(value);
const optional = (value: unknown, check: (v: unknown) => boolean): boolean => value === undefined || check(value);
const socketKey = (value: unknown): value is string => typeof value === "string" && PEER_ROOT_SESSION_ID_PATTERN.test(value);
const iso = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
};
const model = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value) && shape(value as Record<string, unknown>, ["provider", "id"], []) && id((value as Record<string, unknown>).provider) && id((value as Record<string, unknown>).id);

/** Validate an untrusted peer frame. Anything not on the whitelist is rejected, including unknown keys. */
export function isPeerFrame(value: unknown): value is PeerFrame {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  switch (item.type) {
    case "peer_info": return shape(item, ["type"], []);
    case "peer_info_result":
      return shape(item, ["type", "agentId", "rootSessionId", "pid", "ready"], ["name", "cwd", "activity", "model"]) &&
        id(item.agentId) && socketKey(item.rootSessionId) && optional(item.name, (v) => text(v, PEER_NAME_MAX)) && optional(item.cwd, (v) => text(v, PEER_CWD_MAX)) &&
        typeof item.pid === "number" && Number.isInteger(item.pid) && item.pid > 0 && typeof item.ready === "boolean" &&
        optional(item.activity, (v) => typeof v === "string" && AGENT_ACTIVITIES.includes(v)) && optional(item.model, model);
    case "peer_message":
      return shape(item, ["type", "messageId", "fromAgentId", "fromRootSessionId", "toAgentId", "text", "delivery", "createdAt", "expectsReply"], ["fromName", "fromCwd", "replyWithinMs", "replyToMessageId"]) &&
        id(item.messageId) && id(item.fromAgentId) && socketKey(item.fromRootSessionId) && id(item.toAgentId) && text(item.text) &&
        (item.delivery === "steer" || item.delivery === "followUp") && iso(item.createdAt) && typeof item.expectsReply === "boolean" &&
        optional(item.fromName, (v) => text(v, PEER_NAME_MAX)) && optional(item.fromCwd, (v) => text(v, PEER_CWD_MAX)) &&
        optional(item.replyToMessageId, id) &&
        optional(item.replyWithinMs, (v) => typeof v === "number" && Number.isInteger(v) && v >= REPLY_WITHIN_MIN_MS && v <= REPLY_WITHIN_MAX_MS);
    case "peer_ack":
      return shape(item, ["type", "messageId", "result"], ["status", "readAt", "activity", "error"]) &&
        id(item.messageId) && (item.result === "accepted" || item.result === "rejected") &&
        optional(item.status, (v) => typeof v === "string" && ["accepted", "delivered", "dropped", "failed", "unknown"].includes(v)) &&
        optional(item.readAt, iso) && optional(item.activity, (v) => typeof v === "string" && AGENT_ACTIVITIES.includes(v)) && optional(item.error, (v) => text(v, 2048));
    case "peer_delivered":
      return shape(item, ["type", "messageId", "readerAgentId", "readerRootSessionId", "toAgentId", "readAt"], []) &&
        id(item.messageId) && id(item.readerAgentId) && socketKey(item.readerRootSessionId) && id(item.toAgentId) && iso(item.readAt);
    case "peer_dropped":
      return shape(item, ["type", "messageId", "readerAgentId", "readerRootSessionId", "toAgentId", "observedAt"], ["error"]) &&
        id(item.messageId) && id(item.readerAgentId) && socketKey(item.readerRootSessionId) && id(item.toAgentId) && iso(item.observedAt) && optional(item.error, (v) => text(v, 2048));
    case "peer_resumed":
      return shape(item, ["type", "messageId", "readerAgentId", "readerRootSessionId", "toAgentId", "pendingMessageIds", "observedAt"], ["peerName", "peerCwd"]) &&
        id(item.messageId) && id(item.readerAgentId) && socketKey(item.readerRootSessionId) && id(item.toAgentId) && iso(item.observedAt) &&
        Array.isArray(item.pendingMessageIds) && item.pendingMessageIds.length > 0 && item.pendingMessageIds.length <= 256 &&
        (item.pendingMessageIds as unknown[]).every((v) => id(v)) &&
        optional(item.peerName, (v) => text(v, PEER_NAME_MAX)) && optional(item.peerCwd, (v) => text(v, PEER_CWD_MAX));
    default: return false;
  }
}
