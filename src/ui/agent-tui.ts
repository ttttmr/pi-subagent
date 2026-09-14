import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StateCore } from "../core/state.ts";
import { agentWidgetCardLines } from "./agent-format.ts";
import { AgentViewer } from "./agent-viewer.ts";

/** Own session-scoped subscriptions and redraws; RPC/print never construct TUI components. */
export class AgentTuiController {
  private context?: ExtensionContext;
  private state?: StateCore;
  private selfId = "";
  private historical = false;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private viewer?: AgentViewer;

  constructor(pi: ExtensionAPI) {
    pi.registerCommand("agents", { description: "Browse agents, messages and history (read-only)", handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") return;
      if (!this.state) { ctx.ui.notify("Agent registry is not available yet.", "warning"); return; }
      if (this.viewer) return;
      await ctx.ui.custom<void>((tui, theme, keys, done) => {
        const viewer = new AgentViewer(this.state!, this.selfId, this.historical, theme, keys, () => tui.requestRender(), () => tui.terminal.rows, () => { if (this.viewer === viewer) this.viewer = undefined; done(); });
        this.viewer = viewer;
        return viewer;
      }, { overlay: true, overlayOptions: { width: "96%", maxHeight: "95%", anchor: "center", margin: 1 } });
    } });
  }
  attach(ctx: ExtensionContext, state: StateCore | undefined, selfId: string, historical: boolean): void {
    this.dispose();
    if (ctx.mode !== "tui") return;
    this.context = ctx; this.state = state; this.selfId = selfId; this.historical = historical;
    let redraw: (() => void) | undefined;
    ctx.ui.setWidget("pi-subagent", (tui, theme) => {
      redraw = () => tui.requestRender();
      return { invalidate() {}, render: (width: number) => agentWidgetCardLines(state?.getAgents() ?? [], selfId, historical, width, theme) };
    });
    this.unsubscribe = state?.subscribe(() => {
      if (this.timer) return;
      this.timer = setTimeout(() => { this.timer = undefined; redraw?.(); }, 40);
    });
  }
  dispose(): void {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    clearTimeout(this.timer); this.timer = undefined;
    this.viewer?.close(); this.viewer = undefined;
    this.context?.ui.setWidget("pi-subagent", undefined);
    this.context = undefined; this.state = undefined;
  }
}
