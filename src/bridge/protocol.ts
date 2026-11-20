import { encodeJsonl, StrictJsonlDecoder } from "../rpc/line-codec.ts";
import { AGENT_ACTIVITIES, AGENT_STATES, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS } from "../core/types.ts";
import type { AgentReadType, MessageDelivery, MessageStatus, ReadState, RecipientSnapshot, RuntimeFaultPhase } from "../core/types.ts";

/** Maximum bridge frame size; business fields are validated separately before routing. */
export const MAX_BRIDGE_LINE_BYTES = 1024 * 1024;

/**
 * Bumped when a frame changes incompatibly. A reload keeps child processes across a root code change;
 * a child whose hello names another version is refused and restarts with the new code on its next wake.
 */
export const BRIDGE_PROTOCOL_VERSION = 1;

export type BridgeAgentConfig = { name: string; forkId?: string; cwd?: string; model?: { provider: string; id: string }; thinkingLevel?: string; profile?: string };
export type BridgeMessage =
  | { type: "hello"; agentId: string; token: string; connectionId: string; protocol?: number }
  // Reload handshakes; the bridge transport consumes these and never routes them to message handlers.
  // Root reload: the root announces, the child acks and queues outbound frames until it reconnects.
  | { type: "parent_reloading" }
  | { type: "parent_reloading_ack" }
  // Child reload: the child asks, the root acks and queues frames for it until the child reconnects.
  | { type: "reloading" }
  | { type: "reloading_ack" }
  | { type: "reload_cancelled" }
  | { type: "hello_ack"; connectionId: string }
  | { type: "message"; messageId: string; fromAgentId: string; toAgentId: string; text: string; delivery: MessageDelivery; expectsReply?: boolean; replyToMessageId?: string; replyWithinMs?: number }
  | { type: "message_result"; messageId: string; status: MessageStatus; readState?: ReadState; error?: string; recipient?: RecipientSnapshot }
  // Parent → child business delivery; the separate type keeps the two directions distinct.
  | { type: "inbound_message"; messageId: string; fromAgentId: string; toAgentId: string; text: string; delivery: MessageDelivery; createdAt: string; expectsReply: boolean; replyToMessageId?: string; replyWithinMs?: number }
  | { type: "inbound_result"; messageId: string; accepted: boolean; error?: string }
  | { type: "close_request" }
  | { type: "delivered"; messageId: string; agentId: string; sessionFile?: string; observedAt: string }
  | { type: "delivery_receipt"; messageId: string; toAgentId: string; peerAgentId: string; outcome: "delivered" | "dropped"; observedAt: string; senderName?: string; peerName?: string; error?: string }
  | { type: "turn_error"; toAgentId: string; childAgentId: string; childName?: string; error: string; observedAt: string }
  | { type: "runtime_fault"; toAgentId: string; childAgentId: string; childName?: string; code: string; phase: RuntimeFaultPhase; message: string; observedAt: string }
  | { type: "watchdog_alert"; toAgentId: string; childAgentId: string; childName?: string; alertKind: "overdue"; message: string; alertCount?: number; messageId: string; replyDueAt: string; waitedMs: number; readAt?: string; activity?: string; agentState?: string; observedAt: string }
  | { type: "child_create"; requestId: string; parentAgentId: string; config: BridgeAgentConfig; message?: string; expectsReply?: boolean; replyWithinMs?: number }
  | { type: "child_action"; requestId: string; action: "read" | "list" | "status" | "interrupt" | "close" | "resume" | "profiles" | "config" | "models"; agentId?: string; name?: string; detail?: boolean; all?: boolean; provider?: string; query?: string; modelType?: string; currentRef?: string; model?: { provider: string; id: string }; thinkingLevel?: string; recursive?: boolean; states?: string[]; excludeStates?: string[]; limit?: number; page?: number; order?: "newest" | "oldest"; types?: AgentReadType[] }
  | { type: "child_result"; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "close"; agentId: string; reason: "normal" | "parent_exit" | "unknown" }
  | { type: "error"; code: string; message: string };

export function encodeBridgeMessage(message: BridgeMessage): string {
  return encodeJsonl(message, { maxLineBytes: MAX_BRIDGE_LINE_BYTES });
}
export function createBridgeDecoder(onMessage: (message: BridgeMessage) => void, onMalformed?: (line: string, error: Error) => void): StrictJsonlDecoder<BridgeMessage> {
  return new StrictJsonlDecoder((value) => {
    if (!isBridgeMessage(value)) throw new Error("BRIDGE_MESSAGE_INVALID: malformed bridge envelope");
    onMessage(value);
  }, onMalformed, { maxLineBytes: MAX_BRIDGE_LINE_BYTES });
}
/** Validate untrusted envelopes before routing; obsolete business fields are rejected. */
export function isBridgeMessage(value: unknown): value is BridgeMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const textValue = (value: unknown, max = 65_536): value is string => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= max;
  const text = (key: string, optional = false, max = 65_536): boolean =>
    (optional && item[key] === undefined) || textValue(item[key], max);
  const id = (key: string, optional = false): boolean => text(key, optional, 256);
  const oneOf = (key: string, values: readonly string[], optional = false): boolean =>
    (optional && item[key] === undefined) || (typeof item[key] === "string" && values.includes(item[key] as string));
  const bool = (key: string, optional = false): boolean => (optional && item[key] === undefined) || typeof item[key] === "boolean";
  const boundedInt = (key: string, min: number, max: number, optional = false): boolean =>
    (optional && item[key] === undefined) || (typeof item[key] === "number" && Number.isInteger(item[key]) && item[key] >= min && item[key] <= max);
  const recipient = (value: unknown): boolean => {
    if (value === undefined) return true;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const snapshot = value as Record<string, unknown>;
    return AGENT_STATES.includes(snapshot.state as string) && AGENT_ACTIVITIES.includes(snapshot.activity as string)
      && (snapshot.toolName === undefined || textValue(snapshot.toolName, 128))
      && (snapshot.activityForMs === undefined || (typeof snapshot.activityForMs === "number" && Number.isInteger(snapshot.activityForMs) && snapshot.activityForMs >= 0));
  };
  if (["taskId", "task", "kind", "replyTo", "waitMs", "explicitResume", "modelOverride", "thinkingOverride"].some((key) => key in item)) return false;
  // `outcome` is a legacy business field everywhere except the delivery receipt.
  if (item.type !== "delivery_receipt" && "outcome" in item) return false;
  switch (item.type) {
    case "hello": return id("agentId") && id("connectionId") && id("token") && boundedInt("protocol", 1, 1_000_000, true);
    case "parent_reloading": case "parent_reloading_ack": case "reloading": case "reloading_ack": case "reload_cancelled": return true;
    case "hello_ack": return id("connectionId");
    case "message": return id("messageId") && id("fromAgentId") && id("toAgentId") && text("text") && oneOf("delivery", ["steer", "followUp"]) && bool("expectsReply", true) && id("replyToMessageId", true) && boundedInt("replyWithinMs", REPLY_WITHIN_MIN_MS, REPLY_WITHIN_MAX_MS, true);
    case "message_result": return id("messageId") && oneOf("status", ["accepted", "delivered", "dropped", "failed", "unknown"]) && oneOf("readState", ["read", "queued", "unconfirmed", "rejected", "dropped", "unknown"], true) && text("error", true) && recipient(item.recipient);
    case "inbound_message": return id("messageId") && id("fromAgentId") && id("toAgentId") && text("text") && oneOf("delivery", ["steer", "followUp"]) && text("createdAt") && bool("expectsReply") && id("replyToMessageId", true) && boundedInt("replyWithinMs", REPLY_WITHIN_MIN_MS, REPLY_WITHIN_MAX_MS, true);
    case "inbound_result": return id("messageId") && bool("accepted") && text("error", true);
    case "close_request": return true;
    case "delivered": return id("messageId") && id("agentId") && text("sessionFile", true) && text("observedAt");
    case "delivery_receipt": return id("messageId") && id("toAgentId") && id("peerAgentId") && oneOf("outcome", ["delivered", "dropped"]) && text("observedAt") && text("senderName", true, 256) && text("peerName", true, 256) && text("error", true);
    case "turn_error": return id("toAgentId") && id("childAgentId") && text("childName", true, 256) && text("error") && text("observedAt");
    case "runtime_fault": return id("toAgentId") && id("childAgentId") && text("childName", true, 256) && textValue(item.code, 256) && oneOf("phase", ["process", "protocol", "transport", "control", "persistence"]) && text("message") && text("observedAt");
    case "watchdog_alert": return id("toAgentId") && id("childAgentId") && text("childName", true, 256) && oneOf("alertKind", ["overdue"]) && text("message", false, 2048) && boundedInt("alertCount", 1, Number.MAX_SAFE_INTEGER, true) && id("messageId") && text("replyDueAt") && boundedInt("waitedMs", 0, Number.MAX_SAFE_INTEGER) && text("readAt", true) && oneOf("activity", AGENT_ACTIVITIES, true) && oneOf("agentState", AGENT_STATES, true) && text("observedAt");
    case "child_create": {
      const config = item.config;
      if (typeof config !== "object" || config === null || Array.isArray(config)) return false;
      const fields = config as Record<string, unknown>;
      const model = fields.model as Record<string, unknown> | undefined;
      const validProfile = fields.profile === undefined || (typeof fields.profile === "string" && fields.profile.trim().length > 0 && fields.profile.length <= 256);
      return id("requestId") && id("parentAgentId") && text("message", true) && bool("expectsReply", true) && boundedInt("replyWithinMs", REPLY_WITHIN_MIN_MS, REPLY_WITHIN_MAX_MS, true) &&
        typeof fields.name === "string" && fields.name.trim().length > 0 && fields.name.length <= 256 &&
        validProfile && (fields.forkId === undefined || textValue(fields.forkId, 256)) &&
        (fields.cwd === undefined || (typeof fields.cwd === "string" && fields.cwd.length > 0 && fields.cwd.length <= 4096)) &&
        (fields.thinkingLevel === undefined || ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(fields.thinkingLevel))) &&
        (model === undefined || (model !== null && typeof model === "object" && typeof model.provider === "string" && model.provider.length > 0 && typeof model.id === "string" && model.id.length > 0)) &&
        !("tools" in fields) && !("instructions" in fields);
    }
    case "child_action": {
      const action = item.action;
      const model = item.model;
      const validModel = model === undefined || (model !== null && typeof model === "object" && !Array.isArray(model) && textValue((model as Record<string, unknown>).provider, 256) && textValue((model as Record<string, unknown>).id, 256));
      const configFields = action === "config"
        ? (item.model !== undefined || item.thinkingLevel !== undefined) && validModel && oneOf("thinkingLevel", ["off", "minimal", "low", "medium", "high", "xhigh", "max"], true) && !("tools" in item) && !("instructions" in item)
        : item.model === undefined && item.thinkingLevel === undefined;
      return id("requestId") && oneOf("action", ["read", "list", "status", "interrupt", "close", "resume", "profiles", "config", "models"]) && (action === "models" ? item.agentId === undefined : id("agentId", action === "list" || action === "profiles")) && (action === "profiles" ? id("name", true) : item.name === undefined) && (action === "status" || action === "models" ? bool("detail", true) : item.detail === undefined) && (action === "models" ? (bool("all", true) && id("provider", true) && text("query", true, 256) && oneOf("modelType", ["chat", "classifier", "image"], true) && text("currentRef", true, 512)) : item.all === undefined && item.provider === undefined && item.query === undefined && item.modelType === undefined && item.currentRef === undefined) && configFields && bool("recursive", true) &&
      (item.page === undefined || (typeof item.page === "number" && Number.isInteger(item.page) && item.page >= 1)) &&
      (item.order === undefined || item.order === "newest" || item.order === "oldest") &&
      (item.states === undefined || (Array.isArray(item.states) && item.states.length > 0 && item.states.every((state) => AGENT_STATES.includes(state)))) &&
      (item.excludeStates === undefined || (Array.isArray(item.excludeStates) && item.excludeStates.length > 0 && item.excludeStates.every((state) => AGENT_STATES.includes(state)))) &&
      (item.limit === undefined || (typeof item.limit === "number" && Number.isInteger(item.limit) && item.limit >= 1 && item.limit <= 100)) &&
      (item.types === undefined || (Array.isArray(item.types) && item.types.every((type) => ["user", "assistant", "agent_message", "tool_call", "tool_result", "event"].includes(type))));
    }
    case "child_result": return id("requestId") && bool("ok") && text("error", true);
    case "close": return id("agentId") && oneOf("reason", ["normal", "parent_exit", "unknown"]);
    case "error": return id("code") && text("message");
    default: return false;
  }
}
