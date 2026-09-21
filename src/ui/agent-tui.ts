import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StateCore } from "../core/state.ts";
import { AgentViewer } from "./agent-viewer.ts";
import { AgentDetail } from "./agent-detail.ts";
import { AgentMessageBox } from "./agent-message-box.ts";

/** Own session-scoped subscriptions and redraws; RPC/print never construct TUI components. */
export class AgentTuiController {
  private context?: ExtensionContext;
  private state?: StateCore;
  private selfId = "";
  private historical = false;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private viewer?: AgentViewer;
  private widget?: AgentViewer;
  private details: { agentId: string; view: AgentDetail }[] = [];
  private messageBox?: AgentMessageBox;

  constructor(pi: ExtensionAPI) {
    pi.registerCommand("agents", { description: "Browse agents, conversations and queued messages", handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (!this.state) { ctx.ui.notify("Agent registry is not available yet.", "warning"); return; }
      if (this.viewer) return;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const viewer = new AgentViewer(this.state!, this.selfId, this.historical, theme, keys,
          () => tui.requestRender(), () => tui.terminal.rows,
          (agentId) => void this.openDetail(ctx, agentId),
          () => { if (this.viewer === viewer) this.viewer = undefined; done(); },
          { getTuiMode: () => tui.mode, openMessages: (agentId) => void this.openMessages(ctx, agentId) });
        this.viewer = viewer;
        return viewer;
      }, { overlay: true, overlayOptions: { width: "64%", maxHeight: "90%", anchor: "center", margin: 1 } });
    } });
  }

  /** Nested relation clicks stack read-only details; Esc restores the previous view and scroll. */
  private async openDetail(ctx: ExtensionContext, agentId: string): Promise<void> {
    if (!this.state || this.details.at(-1)?.agentId === agentId) return;
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      const detail = new AgentDetail(this.state!, this.selfId, agentId, theme, keys,
        () => tui.requestRender(), () => tui.terminal.rows,
        () => { this.details = this.details.filter((entry) => entry.view !== detail); done(); },
        { tui, historical: this.historical, openDetail: (id) => void this.openDetail(ctx, id), openMessages: (id) => void this.openMessages(ctx, id) });
      this.details.push({ agentId, view: detail });
      return detail;
    }, { overlay: true, overlayOptions: { width: "92%", maxHeight: "92%", anchor: "center", margin: 1 } });
  }

  private async openMessages(ctx: ExtensionContext, agentId: string): Promise<void> {
    if (!this.state || this.messageBox) return;
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      const box = new AgentMessageBox(this.state!, this.selfId, agentId, theme, keys,
        () => tui.requestRender(), () => tui.terminal.rows,
        () => { if (this.messageBox === box) this.messageBox = undefined; done(); });
      this.messageBox = box;
      return box;
    }, { overlay: true, overlayOptions: { width: "86%", maxHeight: "90%", anchor: "center", margin: 1 } });
  }

  attach(ctx: ExtensionContext, state: StateCore | undefined, selfId: string, historical: boolean): void {
    this.dispose();
    if (ctx.mode !== "tui") return;
    this.context = ctx; this.state = state; this.selfId = selfId; this.historical = historical;
    let redraw: (() => void) | undefined;
    ctx.ui.setWidget("pi-subagent", (tui, theme) => {
      this.widget?.dispose();
      if (!state) return { render: () => [], invalidate() {} };
      const widget = new AgentViewer(state, selfId, historical, theme,
        // Widgets are pointer-only and leave all keyboard bindings to the editor.
        { matches: () => false, getKeys: () => [] },
        () => tui.requestRender(), () => tui.terminal?.rows ?? 24,
        (agentId) => void this.openDetail(ctx, agentId), () => {},
        { compact: true, getTuiMode: () => tui.mode, subscribe: false, openMessages: (agentId) => void this.openMessages(ctx, agentId) });
      this.widget = widget;
      redraw = () => { widget.invalidate(); tui.requestRender(); };
      return widget;
    });
    this.unsubscribe = state?.subscribe(() => {
      if (this.timer) return;
      this.timer = setTimeout(() => { this.timer = undefined; redraw?.(); }, 40);
    });
  }
  dispose(): void {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    clearTimeout(this.timer); this.timer = undefined;
    this.messageBox?.close(); this.messageBox = undefined;
    for (const { view } of [...this.details].reverse()) view.close();
    this.details = [];
    this.viewer?.close(); this.viewer = undefined;
    this.widget?.dispose(); this.widget = undefined;
    this.context?.ui.setWidget("pi-subagent", undefined);
    this.context = undefined; this.state = undefined;
  }
}
