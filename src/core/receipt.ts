import type { OutcomeReceipt, TurnErrorReceipt } from "./types.ts";

export const DELIVERY_RECEIPT_TYPE = "pi-subagent-delivery-receipt";
export const TURN_ERROR_TYPE = "pi-subagent-turn-error";

/** Identifier-only receipt text; the body never travels with the outcome. */
export function outcomeReceiptMessage(receipt: OutcomeReceipt): { content: string; details: Record<string, unknown> } {
  const { messageId, toAgentId, peerAgentId, outcome, observedAt, senderName, peerName, error } = receipt;
  const direction = `${toAgentId} → ${peerAgentId}`;
  const detail = outcome === "delivered" ? `read at ${observedAt}` : `${error ?? "no reason recorded"} (${observedAt})`;
  return {
    content: `Delivery ${outcome}: message ${messageId} (${direction}) · ${detail}`,
    details: { messageId, fromAgentId: toAgentId, peerAgentId, outcome, observedAt, ...(senderName ? { senderName } : {}), ...(peerName ? { peerName } : {}), ...(error ? { error } : {}) },
  };
}

/** Turn-end error notification; identifiers and the error reason only. */
export function turnErrorMessage(receipt: TurnErrorReceipt): { content: string; details: Record<string, unknown> } {
  const { toAgentId, childAgentId, childName, error, observedAt } = receipt;
  const name = childName ?? childAgentId;
  return {
    content: `Agent turn error: ${name} (${childAgentId}) · ${error} (${observedAt}) · send a message to continue or inspect with agent_read`,
    details: { toAgentId, childAgentId, error, observedAt, ...(childName ? { childName } : {}) },
  };
}
