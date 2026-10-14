import { getMarkdownTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Markdown, Spacer, Text, visibleWidth, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { StateCore } from "../core/state.ts";
import type { MessageRecord } from "../core/types.ts";
import { agentClipLine, agentDisplayText, agentLabels, withPeerLabels } from "./agent-format.ts";

/** Read-only pending inbound messages, including the message-box window and native queue. */
export class AgentMessageBox implements Component {
  private scroll = 0;
  private height = 1;
  private length = 0;
  private expanded = false;
  private blocks: { messageId: string; start: number; height: number }[] = [];
  private disposed = false;
  private unsubscribe: () => void;

  constructor(private state: StateCore, private selfId: string, private agentId: string, private theme: Theme,
    private keys: Pick<KeybindingsManager, "matches" | "getKeys">, private requestRender: () => void,
    private rows: () => number, private done: () => void) {
    this.unsubscribe = state.subscribe(() => this.requestRender());
  }
  invalidate(): void {}
  dispose(): void { if (this.disposed) return; this.disposed = true; this.unsubscribe(); }
  close(): void { if (this.disposed) return; this.dispose(); this.done(); }
  private move(delta: number): void {
    this.scroll = Math.max(0, Math.min(Math.max(0, this.length - this.height), this.scroll + delta));
    this.requestRender();
  }
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.disposed || event.type !== "wheel") return;
    this.move(event.wheelDelta ?? 0);
    return { handled: true };
  }
  handleInput(data: string): void {
    if (this.disposed) return;
    const match = (key: Parameters<KeybindingsManager["matches"]>[1]) => this.keys.matches(data, key);
    if (match("tui.select.cancel")) this.close();
    else if (data === "e") { this.expanded = !this.expanded; this.requestRender(); }
    else if (match("tui.select.up")) this.move(-1);
    else if (match("tui.select.down")) this.move(1);
    else if (match("tui.select.pageUp")) this.move(-this.height);
    else if (match("tui.select.pageDown")) this.move(this.height);
    else if (match("tui.altScreen.top")) this.move(-Infinity);
    else if (match("tui.altScreen.bottom")) this.move(Infinity);
  }
  private messageCard(message: MessageRecord, labels: ReadonlyMap<string, string>, width: number): string[] {
    // Match Pi's message surfaces: background and padding, not another nested border.
    const card = new Box(width >= 8 ? 1 : 0, 1, (text) => this.theme.bg("customMessageBg", text));
    const sender = labels.get(message.fromAgentId) ?? agentDisplayText(message.fromAgentId);
    card.addChild(new Text(this.theme.fg("accent", `From ${sender}`) + this.theme.fg("dim", ` · ${message.delivery}`), 0, 0));
    card.addChild(new Spacer(1));
    card.addChild(new Markdown(agentDisplayText(message.text), 0, 0, getMarkdownTheme()));
    if (this.expanded) {
      card.addChild(new Spacer(1));
      card.addChild(new Text(this.theme.fg("dim", [
        `Message: ${agentDisplayText(message.messageId)}`,
        `Time: ${agentDisplayText(message.createdAt)}`,
        `From: ${agentDisplayText(message.fromAgentId)}`,
        `To: ${agentDisplayText(message.toAgentId)}`,
      ].join("\n")), 0, 0));
    }
    return card.render(width);
  }

  render(width: number): string[] {
    const framed = width >= 12;
    const inner = Math.max(1, width - (framed ? 4 : 0));
    const messages = this.state.getMessages(this.agentId).filter((message) => message.toAgentId === this.agentId && message.status === "accepted");
    const labels = withPeerLabels(agentLabels(this.state.getAgents(), this.selfId), messages);
    const previousBlocks = this.blocks;
    const anchorIndex = previousBlocks.findIndex((block) => this.scroll >= block.start && this.scroll < block.start + block.height);
    const anchor = previousBlocks[anchorIndex];
    const body: string[] = [];
    this.blocks = messages.map((message, index) => {
      const start = body.length;
      if (index) body.push("");
      body.push(...this.messageCard(message, labels, inner));
      return { messageId: message.messageId, start, height: body.length - start };
    });
    if (anchor) {
      const current = this.blocks.find((block) => block.messageId === anchor.messageId);
      if (current) this.scroll = current.start + Math.min(this.scroll - anchor.start, current.height - 1);
      else {
        // If the viewed message was read, show the next remaining message from its beginning.
        const next = previousBlocks.slice(anchorIndex + 1).map((old) => this.blocks.find((block) => block.messageId === old.messageId)).find(Boolean);
        if (next) this.scroll = next.start;
      }
    }
    if (!body.length) body.push("No queued messages");
    this.height = Math.max(1, this.rows() - 10);
    this.length = body.length;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, body.length - this.height)));
    const lines = [
      this.theme.fg("accent", `Message Box · ${labels.get(this.agentId) ?? this.agentId} · ${messages.length} queued`),
      ...body.slice(this.scroll, this.scroll + this.height),
      this.theme.fg("dim", `${this.scroll + 1}-${Math.min(body.length, this.scroll + this.height)}/${body.length} · e ${this.expanded ? "hide" : "show"} details · ${this.keys.getKeys("tui.select.cancel").join("/")} back`),
    ].map((line) => agentClipLine(line, inner));
    if (!framed) return lines;
    const edge = (text: string) => this.theme.fg("border", text);
    return [edge(`┌${"─".repeat(width - 2)}┐`),
      ...lines.map((line) => `${edge("│")} ${line}${" ".repeat(Math.max(0, inner - visibleWidth(line)))} ${edge("│")}`),
      edge(`└${"─".repeat(width - 2)}┘`)];
  }
}
