import { existsSync, statSync } from "node:fs";
import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { StateCore } from "../core/state.ts";
import type { AgentReadType, AgentRecord } from "../core/types.ts";
import { readAgentHistory } from "../native/agent-history.ts";
import { agentActive, agentClipLine, agentContentLines, agentDisplayText, agentInboundQueue, agentLabels, agentStateColor, agentStateLabel, withPeerLabels } from "./agent-format.ts";
import { agentHistoryItemComponent } from "./agent-history-view.ts";
import { AgentViewer } from "./agent-viewer.ts";

/** Navigation and native tool rendering are presentation-only; no runtime controls are exposed. */
export interface AgentDetailOptions {
  tui?: TUI;
  historical?: boolean;
  openDetail?: (agentId: string) => void;
  openMessages?: (agentId: string) => void;
}

type HistoryPage = ReturnType<typeof readAgentHistory>;
type HistoryItem = HistoryPage["items"][number];
/** One page's classification against the covered window, before anything is committed. */
interface Classified { newer: HistoryItem[]; older: HistoryItem[]; replace: HistoryItem[]; matched: number }

/** The full merged dialog: coordination messages plus native user/assistant/tool/event entries. */
const DIALOG_TYPES: readonly AgentReadType[] = ["user", "assistant", "agent_message", "tool_call", "tool_result", "event"];
const PAGE_SIZE = 30;
const REFRESH_MS = 1_500;
/** One poll burst may fetch this many pages before giving up and resetting to the newest window. */
const CATCH_UP_PAGES = 4;

/** Entries that project to identical keys are still distinct stream items; the merge counts copies. */
function itemKey(item: HistoryItem): string {
  return `${item.type}|${item.entryId}|${item.timestamp ?? ""}|${String(item.toolCallId ?? "")}|${String(item.name ?? "")}`;
}
/** Per-activity observations are heartbeat noise in a dialog; lifecycle milestones and stops stay visible. */
function dropItem(item: HistoryItem): boolean {
  return item.type === "event" && item.event === "agent_observation" && !item.stopReason &&
    !["starting", "closing", "stopped", "closed", "unknown"].includes(String(item.state));
}

/**
 * Read-only detail view stacked above the agent tree: a bounded info header over a
 * chronological conversation list. The list newest-anchors at open, lazy-backfills older
 * pages when scrolled to the top, and tail-follows while the agent keeps working. It owns
 * no send, lifecycle or edit capability.
 */
export class AgentDetail implements Component {
  private items: HistoryItem[] = [];
  /** Multiset of every stream key ever merged, including filtered and collapsed duplicates. */
  private readonly counts = new Map<string, number>();
  /** messageId → items index; later delivery-state envelopes update the row in place. */
  private readonly msgIndex = new Map<string, number>();
  private hasMoreOlder = false;
  private scroll = 0;
  private pinned = true;
  private pendingNew = 0;
  private expanded = false;
  private error?: string;
  /** Rendered entry lines keyed by item; cleared whenever width or expansion changes. */
  private readonly lineCache = new Map<string, string[]>();
  private cacheWidth = -1;
  private cacheExpanded = false;
  private lastFileSig?: string;
  private lastRootLen = -1;
  private bodyHeight = 10;
  private lastBodyLength = 0;
  /** Set by an explicit upward key at the top so backfill follows intent, not background refresh. */
  private wantOlder = false;
  private currentLabels: Map<string, string> = new Map();
  private labelSignature = "";
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private refreshDelay?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private relations?: AgentViewer;
  private relationOrigin?: { x: number; y: number; width: number; height: number };
  private relationsFocused = false;
  private inboundRow = -1;

  constructor(private state: StateCore, private selfId: string, private agentId: string, private theme: Theme, private keys: Pick<KeybindingsManager, "matches" | "getKeys">, private requestRender: () => void, private rows: () => number, private done: () => void, private options: AgentDetailOptions = {}) {
    if (options.openDetail) this.relations = new AgentViewer(state, selfId, options.historical ?? false, theme, keys, requestRender, () => 9,
      options.openDetail, () => { this.relationsFocused = false; },
      { compact: true, getTuiMode: () => options.tui?.mode, subscribe: false, scopeId: agentId, openMessages: options.openMessages });
    this.refresh();
    this.unsubscribe = state.subscribe(() => {
      if (this.refreshDelay || this.disposed) return;
      // Registry writes can burst (activity flips, delivery upgrades); coalesce to one merge.
      this.refreshDelay = setTimeout(() => { this.refreshDelay = undefined; this.refresh(); }, 120);
    });
    this.timer = setInterval(() => this.tick(), REFRESH_MS);
    this.timer.unref?.();
  }

  invalidate(): void { this.lineCache.clear(); this.cacheWidth = -1; this.relations?.invalidate(); }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.relations?.dispose();
    clearInterval(this.timer);
    clearTimeout(this.refreshDelay); this.refreshDelay = undefined;
  }
  close(): void { if (this.disposed) return; this.dispose(); this.done(); }

  private read(page: number): HistoryPage {
    return readAgentHistory(this.state, this.selfId, this.agentId, { types: [...DIALOG_TYPES], limit: PAGE_SIZE, page, includeToolDetails: true });
  }

  private fileSignature(): string {
    const agent = this.state.getAgent(this.agentId);
    if (!agent || !existsSync(agent.childSessionFile)) return "missing";
    try { const stats = statSync(agent.childSessionFile); return `${stats.mtimeMs}:${stats.size}`; }
    catch { return "missing"; }
  }

  /** Poll gate: working agents always merge; settled ones only after the file or registry grew. */
  private tick(): void {
    if (this.disposed) return;
    const agent = this.state.getAgent(this.agentId);
    if (!agent) return;
    const changed = this.fileSignature() !== this.lastFileSig || this.state.nativeEntries().length !== this.lastRootLen;
    if (changed || agentActive(agent.state, agent.activity)) this.refresh();
  }

  /**
   * Classify one newest-anchored page against the covered window. Fetched order is newest→oldest;
   * a known-key run separates items newer than the window from items older than it. A page that
   * starts at or beyond the covered window is entirely older, even when nothing in it overlaps.
   * agent_message envelopes collapse by messageId; filtered items still count as covered so page
   * boundaries keep tracking true stream coverage. This only updates coverage counts; the caller
   * commits the classified pages in one step so multi-page ordering stays chronological.
   */
  private classify(fetched: HistoryItem[], pageStart: number, addedMsg: Set<string>): Classified {
    const remaining = new Map(this.counts);
    const covered = this.coverage();
    const disjointOlder = pageStart > 0 && pageStart >= covered;
    const newer: HistoryItem[] = [], older: HistoryItem[] = [], replace: HistoryItem[] = [];
    let matched = 0, seenKnown = false;
    const count = (key: string) => this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    for (const item of fetched) {
      const key = itemKey(item);
      const left = remaining.get(key) ?? 0;
      if (left > 0) { remaining.set(key, left - 1); matched++; seenKnown = true; continue; }
      if (dropItem(item)) { count(key); continue; }
      const messageId = item.type === "agent_message" && typeof item.messageId === "string" ? item.messageId : undefined;
      if (messageId && (this.msgIndex.has(messageId) || addedMsg.has(messageId))) {
        // A newer envelope updates the displayed status; an older one is a superseded duplicate.
        if (!seenKnown && !disjointOlder) replace.push(item);
        count(key); continue;
      }
      count(key);
      if (messageId) addedMsg.add(messageId);
      (seenKnown || disjointOlder ? older : newer).push(item);
    }
    return { newer, older, replace, matched };
  }

  /**
   * Commit classified pages in one step. Each page's lists are newest→oldest, so concatenating
   * pages preserves that order; display order is its reverse. Committing per page instead would
   * append/prepend later (older) pages past earlier ones and scramble the window.
   */
  private commit(pages: Classified[]): { newer: number; older: number } {
    const older = pages.flatMap((page) => page.older).reverse();
    const newer = pages.flatMap((page) => page.newer).reverse();
    if (older.length) {
      this.items.unshift(...older);
      if (this.msgIndex.size) for (const [id, index] of this.msgIndex) this.msgIndex.set(id, index + older.length);
      older.forEach((item, index) => { if (typeof item.messageId === "string") this.msgIndex.set(item.messageId, index); });
    }
    for (const page of pages) for (const item of page.replace) {
      const index = this.msgIndex.get(String(item.messageId));
      if (index !== undefined) this.items[index] = item;
    }
    if (newer.length) {
      const base = this.items.length;
      this.items.push(...newer);
      newer.forEach((item, index) => { if (typeof item.messageId === "string") this.msgIndex.set(item.messageId, base + index); });
    }
    return { newer: newer.length, older: older.length };
  }

  /** Drop the disconnected old window after a burst outran the bounded catch-up pages. */
  private resetToNewest(newerCount: number): void {
    this.items = this.items.slice(-newerCount);
    this.counts.clear(); this.msgIndex.clear();
    this.items.forEach((item, index) => {
      const key = itemKey(item);
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      if (typeof item.messageId === "string") this.msgIndex.set(item.messageId, index);
    });
    this.hasMoreOlder = true;
  }

  /** Merge newest pages until coverage overlaps the loaded window; safe to call on every tick. */
  refresh(): void {
    if (this.disposed) return;
    this.lastFileSig = this.fileSignature();
    this.lastRootLen = this.state.nativeEntries().length;
    const wasEmpty = this.items.length === 0;
    // Anchor math compares rendered body height before and after, so pairing and spacing stay exact.
    const before = this.cacheWidth > 0 ? this.bodyLines(this.cacheWidth).length : 0;
    try {
      let contiguous = false, page = 0, hasMore = false;
      const pages: Classified[] = [];
      const addedMsg = new Set<string>();
      while (page++ < CATCH_UP_PAGES && !contiguous) {
        const result = this.read(page);
        hasMore = result.hasMore;
        const classified = this.classify(result.items, (page - 1) * PAGE_SIZE, addedMsg);
        pages.push(classified);
        // An empty window has nothing to overlap; the first page alone is a contiguous window.
        contiguous = classified.matched > 0 || !result.hasMore || (wasEmpty && page === 1);
      }
      const committed = this.commit(pages);
      if (committed.newer) {
        if (this.pinned) this.scroll = Infinity;
        else this.pendingNew += committed.newer;
      }
      // Older items arriving on a refresh are natural backfill; keep the scroll anchor stable.
      if (committed.older) {
        this.hasMoreOlder = hasMore;
        if (!this.pinned && this.scroll > 0 && this.cacheWidth > 0) this.scroll += this.bodyLines(this.cacheWidth).length - before;
      } else if (wasEmpty) this.hasMoreOlder = hasMore;
      // A burst that outran the bounded catch-up pages leaves a coverage gap; keep the freshest run.
      if (!contiguous && committed.newer) this.resetToNewest(committed.newer);
      this.error = undefined;
    } catch (error) { this.error = agentDisplayText(error instanceof Error ? error.message : error); }
    this.requestRender();
  }

  /** Fetch deeper pages while they overlap the window; prepended lines shift the scroll anchor. */
  private loadOlder(): void {
    if (!this.hasMoreOlder || this.disposed || !this.items.length) return;
    const before = this.cacheWidth > 0 ? this.bodyLines(this.cacheWidth).length : 0;
    const pages: Classified[] = [];
    const addedMsg = new Set<string>();
    // Page arithmetic follows covered stream positions, not displayed items: dropped churn
    // entries advance coverage without adding a row, so items.length would point inside the
    // window forever and backfill would stall short of the true oldest entry.
    let page = Math.floor(this.coverage() / PAGE_SIZE) + 1;
    let hasMore = false;
    for (let tries = 0; tries < CATCH_UP_PAGES; tries++, page++) {
      let result: HistoryPage;
      try { result = this.read(page); } catch (error) { this.error = agentDisplayText(error instanceof Error ? error.message : error); return; }
      hasMore = result.hasMore;
      const classified = this.classify(result.items, (page - 1) * PAGE_SIZE, addedMsg);
      pages.push(classified);
      if (classified.older.length) break;
      if (!result.hasMore) { this.commit(pages); this.hasMoreOlder = false; return; }
    }
    const committed = this.commit(pages);
    if (committed.older) {
      // At the very top the loaded older items should be visible; below it keep the anchor.
      if (this.scroll > 0 && this.cacheWidth > 0) this.scroll += this.bodyLines(this.cacheWidth).length - before;
      this.hasMoreOlder = hasMore;
    }
  }

  /** Stream positions covered so far, including filtered entries that never render. */
  private coverage(): number {
    let total = 0;
    for (const count of this.counts.values()) total += count;
    return total;
  }

  /** Pi-native components render at the panel width; results are cached per item until layout changes. */
  private linesFor(item: HistoryItem, first: boolean, result?: HistoryItem): string[] {
    // The label signature is part of the key: a same-named sibling appearing later changes the
    // disambiguated labels of already-cached rows, so those rows must re-render.
    const key = `${this.labelSignature}|${first ? "first|" : ""}${itemKey(item)}${result ? `|${itemKey(result)}` : ""}`;
    let lines = this.lineCache.get(key);
    if (!lines) {
      lines = agentHistoryItemComponent(item, this.expanded, this.currentLabels, this.theme, first, result, this.options.tui ? { tui: this.options.tui, cwd: this.state.getAgent(this.agentId)?.cwd ?? ".", selfId: this.agentId, agents: this.state.getAgents() } : undefined).render(this.cacheWidth);
      this.lineCache.set(key, lines);
    }
    return lines;
  }

  private infoLines(agent: AgentRecord | undefined, labels: ReadonlyMap<string, string>, width: number): string[] {
    if (!agent) return [this.theme.fg("warning", "Agent is no longer registered")];
    const label = (id: string) => agentDisplayText(labels.get(id) ?? id);
    const state = agentStateLabel(agent.state, agent.activity);
    const children = this.state.getAgents(agent.agentId);
    const config = [
      agent.model ? `Model: ${agentDisplayText(agent.model.provider)}/${agentDisplayText(agent.model.id)}` : "",
      agent.thinkingLevel ? `Thinking: ${agentDisplayText(agent.thinkingLevel)}` : "",
      agent.profile ? `Profile: ${agentDisplayText(agent.profile.name)}` : "",
    ].filter(Boolean).join(" · ");
    const relations = [
      agent.parentAgentId ? `Parent: ${label(agent.parentAgentId)}` : "",
      children.length ? `Children: ${children.map((child) => label(child.agentId)).join(", ")}` : "",
    ].filter(Boolean).join(" · ");
    // Same read-state split as the tree badge: queued behind a busy turn, unconfirmed while idle.
    const pendingInbound = this.state.countInbound(agent.agentId, "accepted");
    const inboundQueue = agentInboundQueue(agent, pendingInbound);
    return [
      `${this.theme.fg("accent", agentClipLine(agentDisplayText(labels.get(agent.agentId) ?? agent.name), Math.max(1, width - state.length - 2)))} ${this.theme.fg(agentStateColor(agent.state, agent.activity), `· ${state}`)}`,
      agentClipLine(`ID: ${agentDisplayText(agent.agentId)}`, width),
      ...(config ? [agentClipLine(config, width)] : []),
      ...(relations ? [agentClipLine(relations, width)] : []),
      agentClipLine(`Cwd: ${agentDisplayText(agent.cwd)}`, width),
      ...(inboundQueue ? [this.theme.fg(inboundQueue === "queued" ? "dim" : "warning", agentClipLine(`Inbound: ${pendingInbound} ${inboundQueue}`, width))] : []),
      ...(agent.stopReason ? [agentClipLine(`Stop reason: ${agentDisplayText(agent.stopReason)}`, width)] : []),
      ...(agent.lastTurnError ? [agentClipLine(`Last turn error: ${agentDisplayText(agent.lastTurnError.error)} (${agentDisplayText(agent.lastTurnError.observedAt)})`, width)] : []),
      ...(agent.lastRuntimeFault ? [agentClipLine(`Last runtime fault: ${agentDisplayText(agent.lastRuntimeFault.code)} [${agent.lastRuntimeFault.phase}] ${agentDisplayText(agent.lastRuntimeFault.message)} (${agentDisplayText(agent.lastRuntimeFault.observedAt)})`, width)] : []),
      ...(this.expanded ? [
        agentClipLine(`Session: ${agentDisplayText(agent.childSessionFile)}`, width),
        agentClipLine([`Created: ${agentDisplayText(agent.createdAt)}`, agent.lastObservation ? `Observed: ${agentDisplayText(agent.lastObservation.observedAt)}` : "", agent.closedAt ? `Closed: ${agentDisplayText(agent.closedAt)}` : ""].filter(Boolean).join(" · "), width),
      ] : []),
    ];
  }

  /**
   * Entries carry their own leading spacing, mirroring Pi's chat container, so the panel only
   * concatenates rendered blocks. A tool result folds into the call that carries its toolCallId,
   * matching Pi; pairing by position would mismatch parallel calls in one assistant turn.
   */
  private bodyLines(width: number): string[] {
    if (!this.items.length) return this.error ? agentContentLines(this.theme.fg("warning", this.error), width) : ["No conversation entries yet"];
    // Index results by the call they answer; a result without a loaded call still renders alone.
    const resultsByCall = new Map<string, HistoryItem>();
    const callIds = new Set<string>();
    for (const item of this.items) {
      const callId = typeof item.toolCallId === "string" ? item.toolCallId : undefined;
      if (!callId) continue;
      if (item.type === "tool_call") callIds.add(callId);
      else if (item.type === "tool_result") resultsByCall.set(callId, item);
    }
    const consumed = new Set<string>();
    const out: string[] = [];
    for (let index = 0; index < this.items.length; index++) {
      const item = this.items[index]!;
      const callId = typeof item.toolCallId === "string" ? item.toolCallId : undefined;
      if (item.type === "tool_result") {
        // Rendered as part of its call when that call is present; standalone otherwise.
        if (callId && (callIds.has(callId) || consumed.has(callId))) continue;
      }
      const result = item.type === "tool_call" && callId ? resultsByCall.get(callId) : undefined;
      if (result && callId) consumed.add(callId);
      out.push(...this.linesFor(item, index === 0, result));
    }
    return out;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed) return;
    const origin = this.relationOrigin;
    if (origin && event.y >= origin.y && event.y < origin.y + origin.height) {
      return this.relations?.handleMouse({ ...event, x: event.x - origin.x, y: event.y - origin.y, width: origin.width, height: origin.height });
    }
    if (event.type === "click" && event.button === "left" && event.y === this.inboundRow) {
      this.options.openMessages?.(this.agentId);
      return { handled: true };
    }
    if (event.type !== "wheel") return;
    const delta = event.wheelDelta ?? 0;
    this.scroll = Math.max(0, this.scroll + delta);
    if (delta < 0) { this.pinned = false; this.wantOlder = true; }
    this.requestRender();
    return { handled: true };
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    if (data === "\t" && this.relationOrigin) { this.relationsFocused = !this.relationsFocused; this.requestRender(); return; }
    if (this.relationsFocused && this.relationOrigin) { this.relations?.handleInput(data); this.requestRender(); return; }
    if (data === "m") { this.options.openMessages?.(this.agentId); return; }
    const match = (key: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, key);
    if (match("tui.select.cancel")) { this.close(); return; }
    if (match("tui.select.up")) { this.scroll = Math.max(0, this.scroll - 1); this.pinned = false; this.wantOlder = true; }
    else if (match("tui.select.down")) { this.scroll += 1; }
    else if (match("tui.select.pageUp")) { this.scroll = Math.max(0, this.scroll - this.bodyHeight); this.pinned = false; this.wantOlder = true; }
    else if (match("tui.select.pageDown")) { this.scroll += this.bodyHeight; }
    else if (match("tui.altScreen.top")) { this.scroll = 0; this.pinned = false; this.wantOlder = true; }
    else if (match("tui.altScreen.bottom")) { this.scroll = Infinity; this.pinned = true; }
    else if (data === "e") { this.expanded = !this.expanded; }
    else if (data === "r") { this.refresh(); return; }
    this.requestRender();
  }

  render(width: number): string[] {
    const framed = width >= 12;
    if (framed) width -= 4;
    if (this.cacheWidth !== width || this.cacheExpanded !== this.expanded) {
      this.cacheWidth = width; this.cacheExpanded = this.expanded; this.lineCache.clear();
    }
    const labels = withPeerLabels(agentLabels(this.state.getAgents(), this.selfId), this.state.getMessages(this.agentId));
    this.currentLabels = labels;
    // Labels change when agents are added, renamed or removed; re-render rows only when they do.
    const signature = [...labels.entries()].map(([id, name]) => `${id}=${name}`).sort().join(",");
    if (signature !== this.labelSignature) { this.labelSignature = signature; this.lineCache.clear(); }
    const agent = this.state.getAgent(this.agentId);
    const info = this.infoLines(agent, labels, width);
    // Keep the framed panel (info + separator + body + two footers) inside the overlay height.
    const maxHeight = Math.max(8, Math.min(40, this.rows() - 8));
    const relations = this.rows() >= 28 ? this.relations?.render(width) ?? [] : [];
    const relationLines = maxHeight - info.length - 6 >= relations.length ? relations : [];
    const bodyH = Math.max(3, maxHeight - info.length - 3 - relationLines.length);
    this.inboundRow = info.findIndex((line) => agentDisplayText(line).startsWith("Inbound:"));
    if (this.inboundRow >= 0 && framed) this.inboundRow++;
    this.relationOrigin = relationLines.length ? { x: framed ? 2 : 0, y: (framed ? 1 : 0) + info.length + 1 + bodyH, width, height: relationLines.length } : undefined;
    if (!this.relationOrigin) this.relationsFocused = false;
    this.bodyHeight = bodyH;
    // Fill an unfilled viewport, or extend history after an explicit upward key at the top.
    if (this.hasMoreOlder && this.scroll < 4 && (this.wantOlder || this.lastBodyLength < bodyH)) { this.wantOlder = false; this.loadOlder(); }
    const body = this.bodyLines(width);
    this.lastBodyLength = body.length;
    const maxScroll = Math.max(0, body.length - bodyH);
    this.scroll = Math.max(0, Math.min(this.scroll, maxScroll));
    this.pinned = this.scroll >= maxScroll;
    if (this.pinned) this.pendingNew = 0;
    const visible = body.slice(this.scroll, this.scroll + bodyH);
    const hint = (key: Parameters<KeybindingsManager["getKeys"]>[0]) => this.keys.getKeys(key).join("/");
    const status = [
      body.length ? `${this.scroll + 1}-${Math.min(body.length, this.scroll + bodyH)}/${body.length}` : "empty",
      agent && agentActive(agent.state, agent.activity) ? "live" : "",
      agent && agent.parentAgentId !== null && this.lastFileSig === "missing" ? "history file missing" : "",
      this.hasMoreOlder ? "↑ earlier" : "",
      this.pendingNew ? `↓ ${this.pendingNew} new` : "",
      this.items.length && this.error ? `refresh failed: ${this.error}` : "",
      this.expanded ? "expanded" : "",
    ].filter(Boolean).join(" · ");
    const lines = [
      ...info,
      this.theme.fg("dim", "─".repeat(Math.min(width, 60))),
      ...Array.from({ length: bodyH }, (_, index) => visible[index] ?? ""),
      ...relationLines,
      this.theme.fg("dim", `${status}${this.relationOrigin ? this.relationsFocused ? " · [Agents] Tab conversation" : " · Tab agents" : ""}`),
      this.theme.fg("dim", `${hint("tui.select.up")}/${hint("tui.select.down")} scroll · ${hint("tui.select.pageUp")}/${hint("tui.select.pageDown")} page · ${hint("tui.altScreen.bottom")} latest · e details · m messages · r refresh · ${hint("tui.select.cancel")} back`),
    ].map((line) => agentClipLine(line, width));
    if (!framed) return lines;
    const edge = (text: string) => this.theme.fg("border", text);
    const title = " Agent ";
    return [
      edge(`┌${title}${"─".repeat(Math.max(0, width + 2 - visibleWidth(title)))}┐`),
      ...lines.map((line) => `${edge("│")} ${line}${" ".repeat(Math.max(0, width - visibleWidth(line)))} ${edge("│")}`),
      edge(`└${"─".repeat(width + 2)}┘`),
    ];
  }
}
