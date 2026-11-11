import { getSettingsListTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { SettingsList, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult, type TuiMode } from "@earendil-works/pi-tui";
import type { StateCore } from "../core/state.ts";
import { AGENT_STATES, BUSY_ACTIVITIES, type AgentRecord } from "../core/types.ts";
import { agentClipLine, agentInboundQueue, agentLabels, agentStateColor } from "./agent-format.ts";
import { agentRowText, agentWatchdogLabel } from "./agent-row.ts";
import { AGENT_FILTER_MODES, agentFilterLabel, agentFilterMode, agentFilterSelection, agentFilterSet, agentTreeRows, type AgentFilter, type AgentFilterMode, type AgentTreeRow } from "./agent-filter.ts";

/** The same agent list backs the widget, expanded viewer and detail relations. */
export interface AgentViewerOptions {
  compact?: boolean;
  getTuiMode?: () => TuiMode | undefined;
  subscribe?: boolean;
  scopeId?: string;
  openMessages?: (agentId: string) => void;
}

/**
 * Read-only agent tree panel. Enter or a row click opens details; queue badges open messages.
 * Compact and expanded viewports share navigation and hit testing. State updates redraw in place.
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
  private timer?: ReturnType<typeof setInterval>;
  private followSelection = true;
  private mouseRows: { y: number; agentId: string; badgeStart: number; badgeEnd: number }[] = [];
  private treeBounds?: { x: number; y: number; width: number; height: number };
  private viewportHeight = 1;
  private viewportTotal = 0;
  private filterOrigin?: { x: number; y: number; width: number; height: number };

  constructor(private state: StateCore, private selfId: string, private historical: boolean, private theme: Theme, private keys: Pick<KeybindingsManager, "matches" | "getKeys">, private requestRender: () => void, private rows: () => number, private openDetail: (agentId: string) => void, private done: () => void, private options: AgentViewerOptions = {}) {
    this.selectedId = options.scopeId ?? selfId;
    // A fork can be entirely closed; filtering it by default would leave nothing to browse.
    this.filter = historical ? {} : { closed: "hide" };
    this.unsubscribe = options.subscribe === false ? () => {} : state.subscribe(() => this.requestRender());
    if (!historical) { this.timer = setInterval(() => this.requestRender(), 1000); this.timer.unref?.(); }
  }
  invalidate(): void { this.panel?.invalidate(); }
  dispose(): void { if (this.disposed) return; this.disposed = true; this.unsubscribe(); clearInterval(this.timer); }
  close(): void { if (this.disposed) return; this.dispose(); this.done(); }
  private agents(): AgentRecord[] {
    const agents = this.state.getAgents();
    const scope = this.options.scopeId;
    if (!scope) return agents;
    // Re-root a display-only projection; the registry and the current session identity stay unchanged.
    return agents.filter((agent) => agent.agentId === scope || this.state.isAncestor(scope, agent.agentId))
      .map((agent) => agent.agentId === scope ? { ...agent, parentAgentId: null } : agent);
  }
  private treeRows(): AgentTreeRow[] {
    const agents = this.agents();
    const rows = agentTreeRows(agents, this.filter, this.collapsed);
    if (!rows.some((row) => row.agent.agentId === this.selectedId)) {
      const next = agentFilterSelection(agents, this.filter, this.selectedId, this.collapsed);
      if (next) this.select(next);
    }
    return rows;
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
  private select(id: string): void { this.selectedId = id; this.followSelection = true; }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed || this.options.getTuiMode?.() === "regular") return;
    const origin = this.filterOrigin;
    if (origin && event.y >= origin.y && event.y < origin.y + origin.height) {
      const result = this.panel?.handleMouse({ ...event, x: event.x - origin.x, y: event.y - origin.y, width: origin.width, height: origin.height });
      if (result?.handled) { this.requestRender(); return { handled: true }; }
      return;
    }
    if (event.type === "wheel") {
      const bounds = this.treeBounds;
      if (!bounds || event.x < bounds.x || event.x >= bounds.x + bounds.width || event.y < bounds.y || event.y >= bounds.y + bounds.height) return;
      this.treeOffset = Math.max(0, Math.min(Math.max(0, this.viewportTotal - this.viewportHeight), this.treeOffset + (event.wheelDelta ?? 0)));
      this.followSelection = false;
      this.requestRender();
      return { handled: true };
    }
    if (event.type !== "click" || event.button !== "left") return;
    const row = this.mouseRows.find((row) => row.y === event.y);
    if (!row) return;
    this.select(row.agentId);
    if (event.x >= row.badgeStart && event.x < row.badgeEnd) this.options.openMessages?.(row.agentId);
    // Self has an inbox but no detail panel: only its badge is clickable.
    else if (row.agentId !== this.selfId) this.openDetail(row.agentId);
    this.requestRender();
    // Never steal the editor's keyboard focus on a persistent widget click.
    return { handled: true };
  }
  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.focus === "filter") {
      if (data === "x") this.clearFilter(); else this.panel?.handleInput(data);
      this.requestRender(); return;
    }
    const match = (key: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, key);
    if (match("tui.select.cancel")) { if (this.options.compact) this.done(); else this.close(); return; }
    // Self has no detail panel, but it does have an inbox: child, parent and peer messages all queue there.
    if (data === "m") { this.options.openMessages?.(this.selectedId); return; }
    if (data === "f" && !this.options.compact) this.openFilter();
    else {
      const rows = this.treeRows(), index = rows.findIndex((row) => row.agent.agentId === this.selectedId);
      if (match("tui.select.up")) this.select(rows[Math.max(0, index - 1)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.select.down")) this.select(rows[Math.min(rows.length - 1, index + 1)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.select.pageUp")) this.select(rows[Math.max(0, index - this.viewportHeight)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.select.pageDown")) this.select(rows[Math.min(rows.length - 1, index + this.viewportHeight)]?.agent.agentId ?? this.selectedId);
      else if (match("tui.altScreen.top")) this.select(rows[0]?.agent.agentId ?? this.selectedId);
      else if (match("tui.altScreen.bottom")) this.select(rows.at(-1)?.agent.agentId ?? this.selectedId);
      else if (match("tui.editor.cursorLeft")) {
        const agent = this.state.getAgent(this.selectedId);
        if (!this.collapsed.has(this.selectedId) && this.state.getAgents(this.selectedId).length) this.collapsed.add(this.selectedId);
        else if (agent?.parentAgentId) this.select(agent.parentAgentId);
      } else if (match("tui.editor.cursorRight")) {
        if (this.collapsed.has(this.selectedId)) this.collapsed.delete(this.selectedId);
        else { const child = this.state.getAgents(this.selectedId)[0]; if (child) this.select(child.agentId); }
      } else if (match("tui.select.confirm")) { if (this.selectedId !== this.selfId) this.openDetail(this.selectedId); return; }
    }
    this.requestRender();
  }
  render(width: number): string[] {
    const framed = width >= 12;
    if (framed) width -= 4;
    const agents = this.agents(), labels = agentLabels(this.state.getAgents(), this.selfId), tree = this.treeRows();
    this.mouseRows = []; this.treeBounds = undefined; this.filterOrigin = undefined;
    // A lone root is normally hidden, but queued inbound mail (from a peer root, say) needs a visible way in.
    const selfPending = this.historical ? 0 : this.state.countInbound(this.selfId, "accepted");
    if (this.options.compact && (!agents.some((agent) => agent.agentId === (this.options.scopeId ?? this.selfId)) || (tree.length <= 1 && selfPending === 0))) return [];
    const panel = this.focus === "filter" ? this.panel : undefined;
    const panelLines = panel ? panel.render(width).map((line) => agentClipLine(line, width)) : [];
    // Frame, header and two footer lines cost five rows; keep the whole panel inside the overlay height.
    const budget = this.options.compact ? Math.max(1, Math.min(5, this.rows() - 6)) : Math.max(1, this.rows() - 11);
    const panelCost = panelLines.length ? panelLines.length + 1 : 0;
    const height = Math.max(1, Math.min(budget - panelCost, Math.max(tree.length, 1)));
    const selected = tree.findIndex((row) => row.agent.agentId === this.selectedId);
    if (this.followSelection && selected >= 0) this.treeOffset = Math.max(Math.min(this.treeOffset, selected), selected - height + 1);
    this.followSelection = false;
    this.treeOffset = Math.max(0, Math.min(this.treeOffset, Math.max(0, tree.length - height)));
    this.viewportHeight = height; this.viewportTotal = tree.length;
    const now = Date.now(), messages = this.historical ? [] : this.state.getMessages();
    const treeBody = tree.slice(this.treeOffset, this.treeOffset + height).map(({ agent, depth, structural }, index) => {
        const prefix = `${agent.agentId === this.selectedId ? "›" : " "}${"  ".repeat(Math.min(depth, 6))}${this.collapsed.has(agent.agentId) ? "+" : depth ? "└" : "·"} `;
        // Self is a relationship anchor, not an inspectable agent row; it only shows its own inbox depth.
        if (agent.agentId === this.selfId) {
          const own = this.historical ? 0 : this.state.countInbound(agent.agentId, "accepted");
          const selfBadge = own > 0 ? ` · ↓${own}` : "";
          const base = agentClipLine(`${prefix}Self`, width);
          const selfText = selfBadge && visibleWidth(base) + visibleWidth(selfBadge) <= width ? base + this.theme.fg(BUSY_ACTIVITIES.includes(agent.activity) ? "dim" : "warning", selfBadge) : base;
          if (selfBadge) {
            const end = visibleWidth(selfText);
            this.mouseRows.push({ y: index + 1 + (framed ? 1 : 0), agentId: agent.agentId, badgeStart: end - visibleWidth(selfBadge) + (framed ? 2 : 0), badgeEnd: end + (framed ? 2 : 0) });
          }
          return this.theme.fg("accent", selfText);
        }
        // Accepted inbound stays queued behind a busy turn; an idle recipient is overdue.
        const pending = this.state.countInbound(agent.agentId, "accepted");
        const queue = agentInboundQueue(agent, pending);
        const badge = queue === undefined ? "" : ` · ↓${pending}`;
        const watchdog = this.historical ? "" : agentWatchdogLabel(agent.agentId, messages, now);
        const raw = agentRowText(agent, labels.get(agent.agentId)!, prefix, width, badge, watchdog, now, this.historical, this.state.getPublicText(agent.agentId), (text) => this.theme.fg(agentStateColor(agent.state, agent.activity), text));
        const text = badge ? raw.slice(0, -badge.length) + this.theme.fg(queue === "queued" ? "dim" : "warning", badge) : raw;
        const line = agentClipLine(text, width);
        const badgeEnd = visibleWidth(text);
        this.mouseRows.push({ y: index + 1 + (framed ? 1 : 0), agentId: agent.agentId,
          badgeStart: badge && badgeEnd <= width ? badgeEnd - visibleWidth(badge) + (framed ? 2 : 0) : Infinity,
          badgeEnd: badgeEnd + (framed ? 2 : 0) });
        // Structural rows are non-matching context that only exists to keep a match reachable.
        return agent.agentId === this.selectedId || agent.agentId === this.selfId ? this.theme.fg("accent", line) : structural ? this.theme.fg("dim", line) : line;
      });
    this.treeBounds = { x: framed ? 2 : 0, y: framed ? 2 : 1, width, height: treeBody.length };
    if (!treeBody.length) treeBody.push(agentFilterLabel(this.filter) ? "No agents match the filter · f to change" : "No agents");
    // The filter panel sits under the tree so filter changes stay visible against the live rows.
    const body = panel ? [...treeBody, "", ...panelLines] : treeBody;
    if (panel) this.filterOrigin = { x: framed ? 2 : 0, y: (framed ? 1 : 0) + 1 + treeBody.length + 1, width, height: panelLines.length };
    const hint = (key: Parameters<KeybindingsManager["getKeys"]>[0]) => this.keys.getKeys(key).join("/");
    const compactHint = this.options.getTuiMode?.() === "regular"
      ? this.options.scopeId ? "Tab tree · ↑/↓ select · Enter details · m messages" : "/agents to view all"
      : "scroll · click agent · click ↓N for messages";
    const lines = [
      this.theme.fg("accent", agentClipLine(`Agents${this.options.compact ? "" : ` · filter · ${agentFilterLabel(this.filter) || "all"}`}${this.historical ? " · historical" : ""}`, width)),
      ...Array.from({ length: body.length }, (_, index) => body[index] ?? ""),
      ...(!this.options.compact ? [this.theme.fg("dim", agentClipLine(this.focus === "filter" ? "[Filter] space change · x clear · Esc back" : `${hint("tui.select.up")}/${hint("tui.select.down")} select · ${hint("tui.select.confirm")} details · m messages · f filter · ${hint("tui.select.cancel")} close`, width))] : []),
      this.theme.fg("dim", agentClipLine(`${tree.length ? `${this.treeOffset + 1}-${Math.min(tree.length, this.treeOffset + height)}/${tree.length}` : "Read-only"} · ${this.options.compact ? compactHint : "viewing does not start agents"}`, width)),
    ].map((line) => agentClipLine(line, width));
    if (!framed) return lines;
    const edge = (text: string) => this.theme.fg("border", text);
    return [edge(`┌${"─".repeat(width + 2)}┐`), ...lines.map((line) => `${edge("│")} ${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))} ${edge("│")}`), edge(`└${"─".repeat(width + 2)}┘`)];
  }
}
