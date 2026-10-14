import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { BUSY_ACTIVITIES, type AgentRecord } from "../core/types.ts";

/** Remove terminal control sequences from untrusted agent names, messages and tool output. */
export function agentDisplayText(value: unknown): string {
  const text = typeof value === "string" ? value : value === undefined ? "not recorded" : JSON.stringify(value, null, 2) ?? String(value);
  return stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").replace(/\t/g, "  ");
}
/** Lifecycle and activity are observations, never task completion. */
export function agentStateLabel(state: unknown, activity?: unknown): string {
  const label = agentDisplayText(state);
  return state === "open" && activity !== undefined ? agentDisplayText(activity) : label;
}
/** Execution is in flight; live refresh and status color share this classification. */
export function agentActive(state: unknown, activity?: unknown): boolean {
  return ["starting", "closing", "generating", "tool", "compacting", "retrying"].includes(agentStateLabel(state, activity));
}
/** Execution activity is emphasized, never colored as successful task completion. */
export function agentStateColor(state: unknown, activity?: unknown): "accent" | "muted" | "dim" | "warning" {
  const label = agentStateLabel(state, activity);
  if (agentActive(state, activity) && label !== "retrying") return "accent";
  if (["retrying", "stopped", "unknown"].includes(label)) return "warning";
  return label === "idle" ? "muted" : "dim";
}
/**
 * Classify pending inbound like readState: a busy recipient queues messages behind its
 * current turn, while an idle one should have flushed them, which is worth flagging.
 */
export function agentInboundQueue(agent: Pick<AgentRecord, "activity">, pending: number): "queued" | "unconfirmed" | undefined {
  if (pending <= 0) return undefined;
  return BUSY_ACTIVITIES.includes(agent.activity) ? "queued" : "unconfirmed";
}
/** Collision-safe short IDs are derived from this snapshot, with full IDs retained in details. */
export function agentShortIds(agents: readonly Pick<AgentRecord, "agentId">[]): Map<string, string> {
  const ids = agents.map((agent) => agent.agentId);
  return new Map(ids.map((id) => {
    const stem = id.replace(/^(agent_|root_)/, "");
    let length = Math.min(4, stem.length);
    while (length < stem.length && ids.some((other) => other !== id && other.replace(/^(agent_|root_)/, "").slice(0, length) === stem.slice(0, length))) length++;
    const short = stem.slice(0, length);
    return [id, ids.some((other) => other !== id && other.replace(/^(agent_|root_)/, "") === stem) ? id : short];
  }));
}
/** Names are single-line labels; only collisions need a short ID. */
export function agentDisplayName(agent: Pick<AgentRecord, "name" | "agentId">, ids: Map<string, string>, width?: number): string {
  const id = ids.get(agent.agentId);
  const name = agentDisplayText(agent.name).replace(/\n/g, " ");
  if (!id) return width === undefined ? name : agentClipLine(name, width);
  if (width === undefined) return `${name} ${id}`;
  const budget = width - visibleWidth(id) - 1;
  return budget > 0 ? `${agentClipLine(name, budget)} ${id}` : agentClipLine(id, width);
}
/** Maximum characters shown for live detail previews in the Agent tree. */
export const AGENT_PREVIEW_DETAIL_MAX = 10;
/** Sanitize and cap live detail previews without changing the full value kept in state/history. */
export function agentPreviewText(value: unknown): string {
  return Array.from(agentDisplayText(value).replace(/[\r\n]/g, " ")).slice(0, AGENT_PREVIEW_DETAIL_MAX).join("");
}
/** Clip a utility row without overflowing CJK or terminal-width boundaries. */
export function agentClipLine(text: string, width: number): string { return truncateToWidth(text, Math.max(1, width), ""); }
/** Wrap content before applying a visible-line budget, so single huge lines cannot flood the transcript. */
export function agentContentLines(text: string, width: number, limit = Infinity): string[] {
  const lines = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width))).map((line) => agentClipLine(line, width));
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, Math.max(0, limit - 1)), agentClipLine(`… ${lines.length - limit + 1} lines hidden`, width)];
}
/**
 * Label peer roots found on messages. A peer is not an Agent record, so it has no entry in the tree labels;
 * its self-claimed name is shown with a `peer` marker so a message from another session is never mistaken
 * for one of this tree's Agents. Existing labels are never overwritten.
 */
export function withPeerLabels(labels: Map<string, string>, messages: readonly { peer?: { agentId: string; name?: string } }[]): Map<string, string> {
  for (const { peer } of messages) {
    if (!peer || labels.has(peer.agentId)) continue;
    const name = peer.name ? agentDisplayText(peer.name).replace(/\n/g, " ") : agentDisplayText(peer.agentId);
    labels.set(peer.agentId, `${name} · peer`);
  }
  return labels;
}
/** Resolve names once per presentation snapshot, keeping Self anchored to the session. */
export function agentLabels(agents: readonly Pick<AgentRecord, "agentId" | "name">[], selfId: string): Map<string, string> {
  const shorts = agentShortIds(agents);
  const names = agents.map((agent) => agentDisplayText(agent.name).replace(/\n/g, " "));
  const collisions = new Map(agents.filter((agent, index) => names.filter((name) => name === names[index]).length > 1 || names[index] === "Self").map((agent) => [agent.agentId, shorts.get(agent.agentId)!]));
  return new Map(agents.map((agent) => [agent.agentId, agent.agentId === selfId ? "Self" : agentDisplayName(agent, collisions)]));
}
