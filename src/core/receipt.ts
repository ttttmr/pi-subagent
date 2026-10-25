import { boundedText } from "./types.ts";
import type { OutcomeReceipt, PeerResumedReceipt, RuntimeFaultReceipt, TurnErrorReceipt, WatchdogAlertReceipt } from "./types.ts";

export const DELIVERY_RECEIPT_TYPE = "pi-subagent-delivery-receipt";
export const TURN_ERROR_TYPE = "pi-subagent-turn-error";
export const RUNTIME_FAULT_TYPE = "pi-subagent-runtime-fault";
export const WATCHDOG_ALERT_TYPE = "pi-subagent-watchdog";
export const PEER_RESUMED_TYPE = "pi-subagent-peer-resumed";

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

/** Turn-end error notification; identifiers and a bounded error reason only. */
export function turnErrorMessage(receipt: TurnErrorReceipt): { content: string; details: Record<string, unknown> } {
  const { toAgentId, childAgentId, childName, observedAt } = receipt;
  const name = childName ?? childAgentId;
  const error = boundedText(receipt.error, 1024, "turn failed without a recorded reason");
  return {
    content: `Agent turn error: ${name} (${childAgentId}) · ${error} (${observedAt}) · send a message to continue or inspect with agent_read`,
    details: { toAgentId, childAgentId, error, observedAt, ...(childName ? { childName } : {}) },
  };
}

/** Deterministic process/protocol fault notification; unlike behavior alerts, this is code evidence. */
export function runtimeFaultMessage(receipt: RuntimeFaultReceipt): { content: string; details: Record<string, unknown> } {
  const { toAgentId, childAgentId, childName, phase, observedAt } = receipt;
  const name = childName ?? childAgentId;
  const code = boundedText(receipt.code, 256, "PI_SUBAGENT_RUNTIME_FAULT");
  const message = boundedText(receipt.message, 1024, "runtime fault");
  return {
    content: `Agent runtime fault: ${name} (${childAgentId}) · ${code} [${phase}] · ${message} (${observedAt}) · inspect with agent_status / agent_read`,
    details: { toAgentId, childAgentId, code, phase, message, observedAt, ...(childName ? { childName } : {}) },
  };
}

/** Behavior-policy alert: the bound came from the sender, so the alert is diagnostic, not a failure. */
export function watchdogAlertMessage(receipt: WatchdogAlertReceipt): { content: string; details: Record<string, unknown> } {
  const { toAgentId, childAgentId, childName, alertKind, alertCount, messageId, replyDueAt, waitedMs, readAt, activity, agentState, observedAt } = receipt;
  const name = childName ?? childAgentId;
  const message = boundedText(receipt.message, 1024, "reply overdue");
  return {
    content: `Agent watchdog: ${name} (${childAgentId}) · ${alertKind} · ${message} (${observedAt})`,
    details: {
      toAgentId, childAgentId, alertKind, message, ...(alertCount === undefined ? {} : { alertCount }), messageId, replyDueAt, waitedMs, observedAt,
      ...(childName ? { childName } : {}), ...(readAt ? { readAt } : {}),
      ...(activity ? { activity } : {}), ...(agentState ? { agentState } : {}),
    },
  };
}

/** Peer root restarted and still owes replies; sent once per waiting sender on `peer_resumed`. */
export function peerResumedMessage(receipt: PeerResumedReceipt): { content: string; details: Record<string, unknown> } {
  const { toAgentId, peerAgentId, peerRootSessionId, peerName, peerCwd, pendingMessageIds, observedAt } = receipt;
  const name = peerName ?? peerAgentId;
  const count = pendingMessageIds.length;
  return {
    content: `Peer resumed: ${name} (${peerAgentId}@${peerRootSessionId}) is back online · ${count} pending request${count === 1 ? "" : "s"} unanswered (${observedAt})`,
    details: {
      toAgentId, peerAgentId, peerRootSessionId, observedAt, pendingMessageIds,
      ...(peerName ? { peerName } : {}), ...(peerCwd ? { peerCwd } : {}),
    },
  };
}
