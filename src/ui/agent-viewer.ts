import { getSettingsListTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { SettingsList, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { StateCore } from "../core/state.ts";
import { AGENT_STATES, type AgentRecord } from "../core/types.ts";
import { agentClipLine, agentInboundQueue, agentLabels, agentStateColor, agentStateLabel } from "./agent-format.ts";
import { AGENT_FILTER_MODES, agentFilterLabel, agentFilterMode, agentFilterSelection, agentFilterSet, agentTreeRows, type AgentFilter, type AgentFilterMode, type AgentTreeRow } from "./agent-filter.ts";

/**
 * Read-only agent tree panel. Enter opens a stacked detail view through the callback;
 * the panel itself only selects, collapses and filters. State updates redraw in place.
 */
export class AgentViewer implements Component {
  private selectedId: string;
  private collapsed = new Set<string>();
  private focus: "tree" | "filter" = "tree";
  private filter: AgentFilter;
  private panel?: SettingsList;
  private treeOffset = 0;
  private unsubscribe: () => void;
  private disposed = false;

  constructor(private state: StateCore, private selfId: string, private historical: boolean, private theme: Theme, private keys: Pick<KeybindingsManager, "matches" | "getKeys">, private requestRender: () => void, private rows: () => number, private openDetail: (agentId: string) => void, private done: () => void) {
    this.selectedId = selfId;
    // A fork can be entirely closed; filtering it by default would leave nothing to browse.
    this.filter = historical ? {} : { closed: "hide" };
    this.unsubscribe = state.subscribe(() => this.requestRender());
  }
  invalidate(): void { this.panel?.invalidate(); }
  dispose(): void { if (this.disposed) return; this.disposed = true; this.unsubscribe(); }
  close(): void { this.dispose(); this.done(); }
  private agents(): AgentRecord[] { return this.state.getAgents(); }
  private treeRows(): AgentTreeRow[] {
    return agentTreeRows(this.agents(), this.filter, this.collapsed, this.selectedId);
  }
  /** The panel owns every key while it has focus; Esc returns to the tree through its cancel callback. */
  private openFilter(): void {
    this.panel ??= new SettingsList(AGENT_STATES.map((state) => ({ id: state, label: state, currentValue: agentFilterMode(this.filter, state), values: [...AGENT_FILTER_MODES] })), AGENT_STATES.length, getSettingsListTheme(),
      (state, mode) => this.applyFilter(agentFilterSet(this.filter, state, mode as AgentFilterMode)),
      () => { this.focus = "tree"; });
    this.focus = "filter";
  }
  private applyFilter(filter: AgentFilter): void {
    this.filter = filter;
    const next = agentFilterSelection(this.agents(), filter, this.selectedId, this.collapsed);
    if (next) this.select(next);
  }
  private clearFilter(): void {
    this.applyFilter({});
    for (const state of AGENT_STATES) this.panel?.updateValue(state, "any");
  }
  private select(id: string): void { this.selectedId = id; }
  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.focus === "filter") {
      if (data === "x") this.clearFilter(); else this.panel?.handleInput(data);
      this.requestRender(); return;
    }
    const match = (key: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, key);
    if (match("tui.select.cancel")) { this.close(); return; }
    if (data === "f") this.openFilter();
    else {
      const rows = this.treeRows(), index = rows.findIndex((row) => row.agent.agentId === this.selectedId);
      if (match("tui.select.up")) this.select(rows[Math.max(0, index - 1)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.select.down")) this.select(rows[Math.min(rows.length - 1, index + 1)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.editor.cursorLeft")) {
        const agent = this.state.getAgent(this.selectedId);
        if (!this.collapsed.has(this.selectedId) && this.state.getAgents(this.selectedId).length) this.collapsed.add(this.selectedId);
        else if (agent?.parentAgentId) this.select(agent.parentAgentId);
      } else if (match("tui.editor.cursorRight")) {
        if (this.collapsed.has(this.selectedId)) this.collapsed.delete(this.selectedId);
        else { const child = this.state.getAgents(this.selectedId)[0]; if (child) this.select(child.agentId); }
      } else if (match("tui.select.confirm")) { this.openDetail(this.selectedId); return; }
    }
    this.requestRender();
  }
  render(width: number): string[] {
    const framed = width >= 12;
    if (framed) width -= 4;
    const agents = this.agents(), labels = agentLabels(agents, this.selfId), tree = this.treeRows();
    const panel = this.focus === "filter" ? this.panel : undefined;
    const panelLines = panel ? panel.render(width).map((line) => agentClipLine(line, width)) : [];
    // Frame, header and two footer lines cost five rows; keep the whole panel inside the overlay height.
    const budget = Math.max(3, this.rows() - 11);
    const panelCost = panelLines.length ? panelLines.length + 1 : 0;
    const height = Math.max(panel ? 1 : 3, Math.min(budget - panelCost, Math.max(tree.length, panel ? 1 : 3)));
    const selected = tree.findIndex((row) => row.agent.agentId === this.selectedId);
    if (selected >= 0) this.treeOffset = Math.max(Math.min(this.treeOffset, selected), selected - height + 1);
    const treeBody = tree.slice(this.treeOffset, this.treeOffset + height).map(({ agent, depth, structural }) => {
        const prefix = `${agent.agentId === this.selectedId ? "›" : " "}${"  ".repeat(Math.min(depth, 6))}${this.collapsed.has(agent.agentId) ? "+" : depth ? "└" : "·"} `;
        const state = agentStateLabel(agent.state, agent.activity);
        const suffix = ` · ${state}`;
        // Accepted inbound stays queued behind a busy turn; an idle recipient is overdue.
        const pending = this.state.countInbound(agent.agentId, "accepted");
        const queue = agentInboundQueue(agent, pending);
        const badge = queue === undefined ? "" : ` · ↓${pending}`;
        const text = `${prefix}${agentClipLine(labels.get(agent.agentId)!, Math.max(4, width - visibleWidth(prefix + suffix + badge)))}${this.theme.fg(agentStateColor(agent.state, agent.activity), suffix)}${badge ? this.theme.fg(queue === "queued" ? "dim" : "warning", badge) : ""}`;
        const line = agentClipLine(text, width);
        // Structural rows are non-matching context that only exists to keep a match reachable.
        return agent.agentId === this.selectedId || agent.agentId === this.selfId ? this.theme.fg("accent", line) : structural ? this.theme.fg("dim", line) : line;
      });
    if (!treeBody.length) treeBody.push(agentFilterLabel(this.filter) ? "No agents match the filter · f to change" : "No agents");
    // The filter panel sits under the tree so filter changes stay visible against the live rows.
    const body = panel ? [...treeBody, "", ...panelLines] : treeBody;
    const hint = (key: Parameters<KeybindingsManager["getKeys"]>[0]) => this.keys.getKeys(key).join("/");
    const lines = [
      this.theme.fg("accent", agentClipLine(`Agents · filter · ${agentFilterLabel(this.filter) || "all"}${this.historical ? " · historical" : ""}`, width)),
      ...Array.from({ length: body.length }, (_, index) => body[index] ?? ""),
      this.theme.fg("dim", agentClipLine(this.focus === "filter" ? "[Filter] space change · x clear · Esc back" : `${hint("tui.select.up")}/${hint("tui.select.down")} select · ${hint("tui.editor.cursorLeft")}/${hint("tui.editor.cursorRight")} tree · ${hint("tui.select.confirm")} details · f filter · ${hint("tui.select.cancel")} close`, width)),
      this.theme.fg("dim", agentClipLine(`${selected >= 0 ? `${selected + 1}/${tree.length}` : "Read-only"} · viewing does not start agents`, width)),
    ].map((line) => agentClipLine(line, width));
    if (!framed) return lines;
    const edge = (text: string) => this.theme.fg("border", text);
    return [edge(`┌${"─".repeat(width + 2)}┐`), ...lines.map((line) => `${edge("│")} ${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))} ${edge("│")}`), edge(`└${"─".repeat(width + 2)}┘`)];
  }
}
