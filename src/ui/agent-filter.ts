import type { AgentRecord } from "../core/types.ts";
import { AGENT_STATES } from "../core/types.ts";

/** Tri-state per lifecycle state; the filter panel and the tree read the same model, so they cannot disagree. */
export type AgentFilterMode = "any" | "only" | "hide";
export type AgentFilter = Readonly<Record<string, AgentFilterMode>>;
/** Panel cycle order: turning an active filter off is one press from either mode. */
export const AGENT_FILTER_MODES: readonly AgentFilterMode[] = ["any", "only", "hide"];
export type AgentTreeRow = { agent: AgentRecord; depth: number; structural: boolean };

/** Only active modes are stored, so an empty filter means "show every state". */
export function agentFilterSet(filter: AgentFilter, state: string, mode: AgentFilterMode): AgentFilter {
  const next = Object.fromEntries(Object.entries(filter).filter(([key]) => key !== state));
  return mode === "any" ? next : { ...next, [state]: mode };
}
export function agentFilterMode(filter: AgentFilter, state: string): AgentFilterMode { return filter[state] ?? "any"; }
/** `only` selects states, `hide` drops them; both apply to the same model the agent_list contract uses. */
export function agentFilterMatches(agent: Pick<AgentRecord, "state">, filter: AgentFilter): boolean {
  const modes = AGENT_STATES.filter((state) => agentFilterMode(filter, state) !== "any");
  const only = modes.filter((state) => agentFilterMode(filter, state) === "only");
  return (only.length === 0 || only.includes(agent.state)) && !modes.some((state) => state === agent.state && agentFilterMode(filter, state) === "hide");
}
/** Fixed label for the header and the empty state; state order stays the registry enum, never insertion order. */
export function agentFilterLabel(filter: AgentFilter): string {
  const group = (mode: AgentFilterMode) => AGENT_STATES.filter((state) => agentFilterMode(filter, state) === mode).join(", ");
  const only = group("only"), hidden = group("hide");
  return [only ? `only ${only}` : "", hidden ? `hide ${hidden}` : ""].filter(Boolean).join(" · ");
}
/**
 * Filtered tree rows. A matching node shows itself; a non-matching node survives only as dim context for a
 * visible descendant, so include filters never orphan a match. Collapse hides descendants, never a whole
 * matching subtree, and the selection stays visible through external state changes while any row matches.
 */
export function agentTreeRows(agents: readonly AgentRecord[], filter: AgentFilter, collapsed: ReadonlySet<string>, pinned: string | undefined): AgentTreeRow[] {
  const matches = (agent: AgentRecord) => agentFilterMatches(agent, filter);
  const keep = agents.some(matches) ? pinned : undefined;
  const visible = (agent: AgentRecord) => matches(agent) || agent.agentId === keep;
  const visit = (parent: string | null, depth: number): AgentTreeRow[] => agents.filter((agent) => agent.parentAgentId === parent).flatMap((agent) => {
    const descendants = visit(agent.agentId, depth + 1);
    if (!visible(agent) && !descendants.length) return [];
    const row = { agent, depth, structural: !matches(agent) };
    return collapsed.has(agent.agentId) ? [row] : [row, ...descendants];
  });
  return visit(null, 0);
}
/**
 * Filter changes move the selection instead of pinning it, so the tree always shows exactly the filter result:
 * the selection itself, else its nearest matching ancestor, else the first visible row. Undefined means no row matches.
 */
export function agentFilterSelection(agents: readonly AgentRecord[], filter: AgentFilter, selectedId: string, collapsed: ReadonlySet<string> = new Set()): string | undefined {
  const byId = new Map(agents.map((agent) => [agent.agentId, agent]));
  for (let agent = byId.get(selectedId); agent; agent = agent.parentAgentId ? byId.get(agent.parentAgentId) : undefined) if (agentFilterMatches(agent, filter)) return agent.agentId;
  return agentTreeRows(agents, filter, collapsed, undefined).find((row) => !row.structural)?.agent.agentId;
}
