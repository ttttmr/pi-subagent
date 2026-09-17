import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { agentClipLine, agentContentLines, agentDisplayText } from "./agent-format.ts";

/** Presentation-only message fields; a read receipt never implies completed work. */
export interface AgentMessageView {
  fromAgentId: string;
  toAgentId: string;
  text: string;
  status: string;
  delivery?: string;
  messageId?: string;
  createdAt?: string;
  error?: string;
}

/** Shared transcript/viewer layout: one direction, one receipt, one copy of the body. */
export function agentMessageLines(message: AgentMessageView, labels: ReadonlyMap<string, string>, expanded: boolean, width: number, theme?: Theme, initialMessage = false): string[] {
  const color = (role: "accent" | "dim" | "error" | "warning", text: string) => theme ? theme.fg(role, text) : text;
  const endpoint = (id: string) => labels.get(id) ?? agentDisplayText(id);
  const direction = `${endpoint(message.fromAgentId)} → ${endpoint(message.toAgentId)}${message.delivery === "steer" ? " · steer" : ""}`;
  const status = agentDisplayText(message.status);
  const role = status === "failed" ? "error" : status === "dropped" || status === "unknown" ? "warning" : "dim";
  const gap = width - visibleWidth(direction) - visibleWidth(status);
  const header = gap >= 2 ? [color("accent", direction) + " ".repeat(gap) + color(role, status)] : [...agentContentLines(color("accent", direction), width), ...agentContentLines(color(role, status), width)];
  const body = agentContentLines(agentDisplayText(message.text), width, expanded ? Infinity : 7);
  const lines = [...(initialMessage ? [] : header), ...body];
  // Failure reasons remain visible even when a long body is collapsed.
  if (message.error) {
    const label = status === "failed" ? "Delivery failed" : status === "dropped" ? "Delivery dropped" : "Delivery unconfirmed";
    lines.push(...agentContentLines(color(status === "failed" ? "error" : "warning", `${label}: ${agentDisplayText(message.error)}`), width));
  }
  if (expanded) lines.push(...agentContentLines(color("dim", [
    `From: ${message.fromAgentId}`, `To: ${message.toAgentId}`,
    ...(message.messageId ? [`Message: ${message.messageId}`] : []),
    ...(message.createdAt ? [`Time: ${message.createdAt}`] : []),
    ...(message.delivery ? [`Delivery: ${message.delivery}`] : []),
    ...(status === "delivered" ? ["Read confirmed by the recipient session."] : []),
  ].join("\n")), width));
  return lines.map((line) => agentClipLine(line, width));
}
