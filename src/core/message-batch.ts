/** Transport envelope only; each member retains its own message ID and reply contract. */
export const AGENT_MESSAGE_BATCH_TYPE = "pi-subagent-message-batch";

/** Original custom message payload, before receiver-side batching. */
export interface AgentMessagePayload {
  customType: string;
  content: string;
  display: boolean;
  details?: Record<string, unknown>;
}

/** Decode one level only. Malformed/nested envelopes must never acknowledge arbitrary IDs. */
export function agentBatchMembers(message: { customType?: unknown; details?: unknown }): AgentMessagePayload[] {
  if (message.customType !== AGENT_MESSAGE_BATCH_TYPE || !message.details || typeof message.details !== "object") return [];
  const details = message.details as Record<string, unknown>;
  if (details.version !== 1 || !Array.isArray(details.messages)) return [];
  if (!details.messages.every((item) => item && typeof item === "object" && typeof item.customType === "string" && item.customType !== AGENT_MESSAGE_BATCH_TYPE && typeof item.content === "string" && typeof item.display === "boolean" && (item.details === undefined || (item.details !== null && typeof item.details === "object" && !Array.isArray(item.details))))) return [];
  return details.messages as AgentMessagePayload[];
}

/** Singletons keep their native shape; multi-message batches enter the model as one payload. */
export function agentBatchPayload(messages: AgentMessagePayload[]): AgentMessagePayload {
  if (messages.length === 1) return messages[0]!;
  return {
    customType: AGENT_MESSAGE_BATCH_TYPE,
    content: messages.map((message, index) => `[Batch message ${index + 1}/${messages.length} · ${message.customType}]\n${message.content}`).join("\n\n"),
    display: messages.some((message) => message.display),
    details: { version: 1, messages },
  };
}

/** Only actual coordination arrivals generate per-message read acknowledgements. */
export function agentDeliveryMessageIds(message: { customType?: unknown; details?: unknown }): string[] {
  const members = message.customType === AGENT_MESSAGE_BATCH_TYPE ? agentBatchMembers(message) : [message];
  return [...new Set(members.flatMap((member) => {
    if (member.customType !== "pi-subagent-message" || !member.details || typeof member.details !== "object") return [];
    const id = (member.details as Record<string, unknown>).messageId;
    return typeof id === "string" && id.length > 0 ? [id] : [];
  }))];
}
