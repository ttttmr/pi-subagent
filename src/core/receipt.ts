import type { OutcomeReceipt } from "./types.ts";

export const DELIVERY_RECEIPT_TYPE = "pi-subagent-delivery-receipt";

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
