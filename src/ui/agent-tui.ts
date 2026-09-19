import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StateCore } from "../core/state.ts";
import { agentWidgetCardLines } from "./agent-format.ts";
import { AgentViewer } from "./agent-viewer.ts";
import { AgentDetail } from "./agent-detail.ts";

/** Own session-scoped subscriptions and redraws; RPC/print never construct TUI components. */
export class AgentTuiController {
  private context?: ExtensionContext;
  private state?: StateCore;
  private selfId = "";
  private historical = false;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private viewer?: AgentViewer;
  private detail?: AgentDetail;

  constructor(pi: ExtensionAPI) {
    pi.registerCommand("agents", { description: "Browse the agent tree and read-only conversations", handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (!this.state) { ctx.ui.notify("Agent registry is not available yet.", "warning"); return; }
      if (this.viewer) return;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const viewer = new AgentViewer(this.state!, this.selfId, this.historical, theme, keys,
          () => tui.requestRender(), () => tui.terminal.rows,
          (agentId) => void this.openDetail(ctx, agentId),
          () => { if (this.viewer === viewer) this.viewer = undefined; done(); });
        this.viewer = viewer;
        return viewer;
      }, { overlay: true, overlayOptions: { width: "64%", maxHeight: "90%", anchor: "center", margin: 1 } });
    } });
  }

  /** The detail panel stacks above the tree as a second overlay; Esc restores tree focus. */
  private async openDetail(ctx: ExtensionContext, agentId: string): Promise<void> {
    if (this.detail || !this.state) return;
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      const detail = new AgentDetail(this.state!, this.selfId, agentId, theme, keys,
        () => tui.requestRender(), () => tui.terminal.rows,
        () => { if (this.detail === detail) this.detail = undefined; done(); });
      this.detail = detail;
      return detail;
    }, { overlay: true, overlayOptions: { width: "92%", maxHeight: "92%", anchor: "center", margin: 1 } });
  }

  attach(ctx: ExtensionContext, state: StateCore | undefined, selfId: string, historical: boolean): void {
    this.dispose();
    if (ctx.mode !== "tui") return;
    this.context = ctx; this.state = state; this.selfId = selfId; this.historical = historical;
    let redraw: (() => void) | undefined;
    ctx.ui.setWidget("pi-subagent", (tui, theme) => {
      let lines: string[] | undefined;
      let linesWidth = -1;
      // Registry writes clear the cache through the same path that asks for a frame.
      redraw = () => { lines = undefined; linesWidth = -1; tui.requestRender(); };
      return {
        invalidate() { lines = undefined; linesWidth = -1; },
        render: (width: number) => {
          if (lines !== undefined && linesWidth === width) return lines;
          lines = agentWidgetCardLines(state?.getAgents() ?? [], selfId, historical, width, theme, (agentId) => state?.countInbound(agentId, "accepted") ?? 0);
          linesWidth = width;
          return lines;
        },
      };
    });
    this.unsubscribe = state?.subscribe(() => {
      if (this.timer) return;
      this.timer = setTimeout(() => { this.timer = undefined; redraw?.(); }, 40);
    });
  }
  dispose(): void {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    clearTimeout(this.timer); this.timer = undefined;
    this.detail?.close(); this.detail = undefined;
    this.viewer?.close(); this.viewer = undefined;
    this.context?.ui.setWidget("pi-subagent", undefined);
    this.context = undefined; this.state = undefined;
  }
}
