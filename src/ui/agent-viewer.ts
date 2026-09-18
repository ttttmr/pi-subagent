import { existsSync } from "node:fs";
import { getSettingsListTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { SettingsList, visibleWidth, type Component } from "@earendil-works/pi-tui";
import type { StateCore } from "../core/state.ts";
import { AGENT_STATES, type AgentReadType, type AgentRecord } from "../core/types.ts";
import { readAgentHistory } from "../native/agent-history.ts";
import { agentClipLine, agentContentLines, agentLabels, agentDisplayText, agentStateLabel } from "./agent-format.ts";
import { AGENT_FILTER_MODES, agentFilterLabel, agentFilterMode, agentFilterSelection, agentFilterSet, agentTreeRows, type AgentFilter, type AgentFilterMode, type AgentTreeRow } from "./agent-filter.ts";
import { agentMessageLines } from "./agent-messages.ts";
import { agentHistoryText } from "./agent-renderers.ts";

type AgentHistoryPage = ReturnType<typeof readAgentHistory>;
const dialogTypes: AgentReadType[] = ["user", "assistant", "tool_call", "tool_result", "event"];

/** Read-only tree browser; no runtime, send, lifecycle or session-switch capabilities are passed in. */
export class AgentViewer implements Component {
  private selectedId: string;
  private collapsed = new Set<string>();
  private focus: "tree" | "detail" | "filter" = "tree";
  private filter: AgentFilter;
  private panel?: SettingsList;
  private tab = 0;
  private height = 20;
  private treeOffset = 0;
  private offsets = new Map<string, number>();
  private messagePages = new Map<string, number>();
  private history?: AgentHistoryPage;
  private historyAgentId?: string;
  private historyCursors: (string | undefined)[] = [undefined];
  private historyPage = 0;
  private historyPositions = new Map<string, { cursors: (string | undefined)[]; page: number }>();
  private historyError?: string;
  private historyStale = false;
  private expandedDetails = false;
  private unsubscribe: () => void;
  private disposed = false;

  constructor(private state: StateCore, private selfId: string, private historical: boolean, private theme: Theme, private keys: Pick<KeybindingsManager, "matches" | "getKeys">, private requestRender: () => void, private rows: () => number, private done: () => void) {
    this.selectedId = selfId;
    // A fork can be entirely closed; filtering it by default would leave nothing to browse.
    this.filter = historical ? {} : { closed: "hide" };
    this.unsubscribe = state.subscribe(() => { this.historyStale = true; this.requestRender(); });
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
  private offsetKey(): string { return `${this.selectedId}:${this.tab}:${this.tab === 1 ? this.messagePages.get(this.selectedId) ?? 0 : this.tab === 2 ? this.historyPage : 0}`; }
  private offset(): number { return this.offsets.get(this.offsetKey()) ?? 0; }
  private select(id: string): void {
    if (this.selectedId === id) return;
    this.selectedId = id;
    if (this.tab === 2) this.loadHistory(true);
  }
  private loadHistory(restorePosition: boolean): void {
    if (restorePosition || this.historyAgentId !== this.selectedId) {
      if (this.historyAgentId) this.historyPositions.set(this.historyAgentId, { cursors: this.historyCursors, page: this.historyPage });
      const saved = this.historyPositions.get(this.selectedId);
      this.historyCursors = saved?.cursors ?? [undefined]; this.historyPage = saved?.page ?? 0;
    }
    this.historyAgentId = this.selectedId; this.history = undefined; this.historyError = undefined;
    const agent = this.state.getAgent(this.selectedId);
    if (!agent) { this.historyError = "No agent registered yet"; return; }
    if (!existsSync(agent.childSessionFile)) { this.historyError = "History file missing"; return; }
    try { this.history = readAgentHistory(this.state, this.selfId, this.selectedId, { types: dialogTypes, cursor: this.historyCursors[this.historyPage], limit: 30 }); }
    catch (error) { this.historyError = `History read failed: ${String(error)}`; }
    this.historyStale = false;
  }
  private page(direction: number): void {
    if (this.tab === 1) {
      const page = this.messagePages.get(this.selectedId) ?? 0;
      const last = Math.max(0, Math.ceil(this.state.countMessages(this.selectedId) / 10) - 1);
      this.messagePages.set(this.selectedId, Math.max(0, Math.min(last, page + direction)));
    } else if (this.tab === 2) {
      if (direction > 0 && this.history?.hasMore) { this.historyCursors[this.historyPage + 1] = this.history.nextCursor; this.historyPage++; this.loadHistory(false); }
      else if (direction < 0 && this.historyPage > 0) { this.historyPage--; this.loadHistory(false); }
    }
  }
  handleInput(data: string): void {
    if (this.disposed) return;
    if (this.focus === "filter") {
      if (data === "x") this.clearFilter(); else this.panel?.handleInput(data);
      this.requestRender(); return;
    }
    const match = (key: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, key);
    if (match("tui.select.cancel")) {
      if (this.focus === "detail") this.focus = "tree";
      else { this.close(); return; }
    } else if (match("tui.input.tab")) this.focus = this.focus === "tree" ? "detail" : "tree";
    else if (["1", "2", "3"].includes(data)) {
      this.tab = Number(data) - 1; this.focus = "detail";
      if (this.tab === 2 && this.historyAgentId !== this.selectedId) this.loadHistory(true);
    } else if (data === "r" && this.tab === 2) this.loadHistory(false);
    else if (data === "n" || data === "p") this.page(data === "n" ? 1 : -1);
    else if (data === "e") this.expandedDetails = !this.expandedDetails;
    else if (data === "f") this.openFilter();
    else if (this.focus === "tree") {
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
      } else if (match("tui.select.confirm")) this.focus = "detail";
    } else {
      const delta = match("tui.select.up") ? -1 : match("tui.select.down") ? 1 : match("tui.select.pageUp") ? -this.height : match("tui.select.pageDown") ? this.height : 0;
      this.offsets.set(this.offsetKey(), Math.max(0, this.offset() + delta));
    }
    this.requestRender();
  }
  private detailText(width: number): string {
    const agent = this.state.getAgent(this.selectedId);
    if (!agent) return "No agents registered yet.\nViewing does not start agents.";
    const agents = this.agents(), labels = agentLabels(agents, this.selfId);
    const label = (id: string) => labels.get(id) ?? id;
    if (this.tab === 0) {
      return agentDisplayText([
        `State: ${agentStateLabel(agent.state, agent.activity)}`,
        ...(agent.parentAgentId ? [`Parent: ${label(agent.parentAgentId)}`] : []),
        ...(agents.some((item) => item.parentAgentId === agent.agentId) ? [`Children: ${agents.filter((item) => item.parentAgentId === agent.agentId).map((child) => label(child.agentId)).join(", ")}`] : []),
        ...(agent.stopReason ? [`Stop reason: ${agent.stopReason}`] : []),
        ...(agent.lastTurnError ? [`Last turn error: ${agent.lastTurnError.error} (${agent.lastTurnError.observedAt})`] : []),
        ...(this.expandedDetails ? [`ID: ${agent.agentId}`, ...(agent.profile ? [`Profile: ${agent.profile.name}`] : []), ...(agent.model ? [`Model: ${agent.model.provider}/${agent.model.id}`] : []), ...(agent.thinkingLevel ? [`Thinking: ${agent.thinkingLevel}`] : []), `Cwd: ${agent.cwd}`, ...(agent.lastObservation ? [`Observed: ${agent.lastObservation.observedAt}`] : []), `Session: ${agent.childSessionFile}`] : []),
      ].join("\n"));
    }
    if (this.tab === 1) {
      const count = this.state.countMessages(agent.agentId), page = this.messagePages.get(agent.agentId) ?? 0;
      const messages = this.state.getMessages(agent.agentId, { offset: page * 10, limit: 10 });
      return [`Messages: ${count} · page ${page + 1}/${Math.max(1, Math.ceil(count / 10))}`, ...messages.map((message) => `\n${agentMessageLines(message, labels, this.expandedDetails, width, this.theme).join("\n")}`), ...(messages.length ? [] : ["No messages"])].join("\n");
    }
    if (this.historyError) return agentDisplayText(this.historyError);
    if (!this.history) return "Press 3 to load history";
    return [`History · page ${this.historyPage + 1}${this.historyStale ? " · state changed, r to refresh" : ""}`, "Bounded visible history; content may be truncated.", agentHistoryText(this.history.items, this.expandedDetails, labels, width) || "No entries on this page", this.history.hasMore ? "n: next page" : "End of history · r: refresh"].join("\n\n");
  }
  render(width: number): string[] {
    const framed = width >= 12;
    if (framed) width -= 4;
    const totalHeight = Math.max(5, Math.min(30, this.rows() - 6));
    this.height = Math.max(1, totalHeight - 5);
    const agents = this.agents(), labels = agentLabels(agents, this.selfId), tree = this.treeRows();
    const selected = tree.findIndex((row) => row.agent.agentId === this.selectedId);
    if (selected >= 0) this.treeOffset = Math.max(Math.min(this.treeOffset, selected), selected - this.height + 1);
    const wide = width >= 90, leftWidth = wide ? Math.min(38, Math.floor(width * 0.34)) : width;
    const rightWidth = wide ? width - leftWidth - 3 : width;
    const left = tree.slice(this.treeOffset, this.treeOffset + this.height).map(({ agent, depth, structural }) => {
      const prefix = `${agent.agentId === this.selectedId ? "›" : " "}${"  ".repeat(Math.min(depth, 6))}${this.collapsed.has(agent.agentId) ? "+" : depth ? "└" : "·"} `;
      const suffix = agent.agentId === this.selfId ? "" : ` · ${agentStateLabel(agent.state, agent.activity)}`;
      const text = agentClipLine(`${prefix}${agentClipLine(labels.get(agent.agentId)!, Math.max(4, leftWidth - visibleWidth(prefix + suffix)))}${suffix}`, leftWidth);
      // Structural rows are non-matching context that only exists to keep a match reachable.
      return agent.agentId === this.selectedId || agent.agentId === this.selfId ? this.theme.fg("accent", text) : structural ? this.theme.fg("dim", text) : text;
    });
    if (!left.length) left.push(agentFilterLabel(this.filter) ? "No agents match the filter · f to change" : "No agents");
    const detail = agentContentLines(this.detailText(rightWidth), rightWidth);
    const offset = Math.min(this.offset(), Math.max(0, detail.length - this.height));
    this.offsets.set(this.offsetKey(), offset);
    const panel = this.focus === "filter" && this.panel ? this.panel.render(wide ? rightWidth : width).map((line) => agentClipLine(line, wide ? rightWidth : width)) : undefined;
    const right = panel ?? detail.slice(offset, offset + this.height);
    const body = Array.from({ length: this.height }, (_, index) => {
      if (!wide) return (this.focus === "tree" ? left : right)[index] ?? "";
      const line = left[index] ?? "";
      return `${line}${" ".repeat(Math.max(0, leftWidth - visibleWidth(line)))} ${this.theme.fg("dim", "│")} ${right[index] ?? ""}`;
    });
    const hint = (key: Parameters<KeybindingsManager["getKeys"]>[0]) => this.keys.getKeys(key).join("/");
    const selectedLabel = labels.get(this.selectedId);
    const lines = [
      this.theme.fg("accent", agentClipLine(`Agents${!wide && this.focus === "detail" && selectedLabel ? ` · ${selectedLabel}` : ""} · filter · ${agentFilterLabel(this.filter) || "all"}`, width)),
      agentClipLine(`${this.historical ? "Historical" : "Read-only"} · ${this.focus === "tree" ? "[Tree]" : this.focus === "filter" ? "[Filter]" : "Tree"} · ${(width < 70 ? ["Info", "Msgs", "Log"] : ["Info", "Messages", "History"]).map((name, index) => `${index + 1} ${this.tab === index ? `[${name}]` : name}`).join("  ")} · ${offset + 1}/${detail.length}`, width),
      ...body,
      this.theme.fg("dim", agentClipLine(`${hint("tui.select.up")}/${hint("tui.select.down")} ${this.focus === "detail" ? "scroll" : "select"} · ${hint("tui.input.tab")} focus · ${hint("tui.select.cancel")} ${this.focus === "tree" ? "close" : "back"}`, width)),
      this.theme.fg("dim", agentClipLine(this.focus === "tree" ? `${hint("tui.editor.cursorLeft")}/${hint("tui.editor.cursorRight")} tree · ${hint("tui.select.confirm")} details` : this.focus === "filter" ? "space change · x clear filters" : `${hint("tui.select.pageUp")}/${hint("tui.select.pageDown")} scroll page`, width)),
      this.theme.fg("dim", agentClipLine(`1/2/3 tabs · n/p pages${this.tab === 2 ? " · r refresh" : ""} · f filter · e details`, width)),
    ].map((line) => agentClipLine(line, width));
    if (!framed) return lines;
    const edge = (text: string) => this.theme.fg("border", text);
    return [edge(`┌${"─".repeat(width + 2)}┐`), ...lines.map((line) => `${edge("│")} ${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))} ${edge("│")}`), edge(`└${"─".repeat(width + 2)}┘`)];
  }
}
