import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../core/types.ts";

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
/** Execution activity is emphasized, never colored as successful task completion. */
export function agentStateColor(state: unknown, activity?: unknown): "accent" | "muted" | "dim" | "warning" {
  const label = agentStateLabel(state, activity);
  if (["starting", "closing", "generating", "tool", "compacting"].includes(label)) return "accent";
  if (["retrying", "stopped", "unknown"].includes(label)) return "warning";
  return label === "idle" ? "muted" : "dim";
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
/** Clip a utility row without overflowing CJK or terminal-width boundaries. */
export function agentClipLine(text: string, width: number): string { return truncateToWidth(text, Math.max(1, width), ""); }
/** Wrap content before applying a visible-line budget, so single huge lines cannot flood the transcript. */
export function agentContentLines(text: string, width: number, limit = Infinity): string[] {
  const lines = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width))).map((line) => agentClipLine(line, width));
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, Math.max(0, limit - 1)), agentClipLine(`… ${lines.length - limit + 1} lines hidden`, width)];
}
/** Resolve names once per presentation snapshot, keeping Self anchored to the session. */
export function agentLabels(agents: readonly Pick<AgentRecord, "agentId" | "name">[], selfId: string): Map<string, string> {
  const shorts = agentShortIds(agents);
  const names = agents.map((agent) => agentDisplayText(agent.name).replace(/\n/g, " "));
  const collisions = new Map(agents.filter((agent, index) => names.filter((name) => name === names[index]).length > 1 || names[index] === "Self").map((agent) => [agent.agentId, shorts.get(agent.agentId)!]));
  return new Map(agents.map((agent) => [agent.agentId, agent.agentId === selfId ? "Self" : agentDisplayName(agent, collisions)]));
}
/** Compact widget projects only immediate relations, never session files or counts. */
export function agentWidgetLines(agents: AgentRecord[], selfId: string, historical: boolean, width: number, theme?: Theme): string[] {
  const self = agents.find((agent) => agent.agentId === selfId);
  if (!self) return [];
  const active = (agent: AgentRecord) => ["starting", "closing"].includes(agent.state) || (agent.state === "open" && ["generating", "tool", "compacting", "retrying"].includes(agent.activity));
  const children = agents.filter((agent) => agent.parentAgentId === selfId).reverse().sort((a, b) => Number(active(b)) - Number(active(a)) || b.createdAt.localeCompare(a.createdAt));
  if (!self.parentAgentId && !children.length) return [];
  const parent = agents.find((agent) => agent.agentId === self.parentAgentId);
  const labels = agentLabels(agents, selfId);
  const color = (role: "accent" | "muted" | "dim" | "warning", text: string) => theme ? theme.fg(role, text) : text;
  const row = (agent: AgentRecord, prefix: string, relation = "") => {
    const status = agentStateLabel(agent.state, agent.activity);
    const suffix = `${relation} · ${status}`;
    return `${prefix}${agentClipLine(labels.get(agent.agentId)!, Math.max(1, width - visibleWidth(prefix + suffix)))}${relation} · ${color(agentStateColor(agent.state, agent.activity), status)}`;
  };
  const selfLabel = color("accent", "Self");
  const lines = parent ? [row(parent, "", " (parent)"), `└─ ${selfLabel}`] : [self.parentAgentId ? `Parent · ${color("warning", "unknown")}` : selfLabel];
  if (self.parentAgentId && !parent) lines.push(`└─ ${selfLabel}`);
  if (historical) lines[0] += " · historical";
  const shown = children.slice(0, 5);
  for (const child of shown) lines.push(row(child, `${self.parentAgentId ? "   " : ""}${child === children.at(-1) ? "└─" : "├─"} `));
  if (children.length > shown.length) lines.push(`${self.parentAgentId ? "   " : ""}└─ …`);
  return lines.map((line) => agentClipLine(line, width));
}
