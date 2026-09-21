import { getMarkdownTheme, AssistantMessageComponent, UserMessageComponent, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, Text, type Component } from "@earendil-works/pi-tui";
import { agentDisplayText, agentStateLabel } from "./agent-format.ts";
import { agentMessageLines } from "./agent-messages.ts";
import { agentNativeToolComponent, type AgentNativeToolContext } from "./agent-native-tool.ts";

/** One projected history entry; the shape is defined by the native reader's projection. */
export type AgentHistoryViewItem = { type: string; entryId: string; timestamp?: string; [key: string]: unknown };

const OSC133 = /\x1b\]133;[ABC]\x07/g;

/**
 * Pi-native transcript rendering for the detail panel. User and assistant entries reuse Pi's own
 * message components (Markdown, code highlighting, user-message card, thinking visibility), tool
 * entries reuse its boxed title/output shell, and coordination/event entries keep the shared layout
 * that the `agent_read` tool card also uses. Each entry carries the same leading spacing Pi's chat
 * container gives it, so the panel reads like the main transcript. Nothing here sends or edits.
 */
export function agentHistoryItemComponent(item: AgentHistoryViewItem, expanded: boolean, labels: ReadonlyMap<string, string>, theme: Theme, first = false, result?: AgentHistoryViewItem, nativeTools?: AgentNativeToolContext): Component {
  if (item.type === "agent_message") {
    return spaced(new DeferredComponent((width) => agentMessageLines({
      fromAgentId: String(item.fromAgentId), toAgentId: String(item.toAgentId), text: String(item.text), status: String(item.status),
      delivery: item.delivery as string | undefined, messageId: item.messageId as string | undefined,
      createdAt: item.createdAt as string | undefined, error: item.error as string | undefined,
    }, labels, expanded, width, theme)), first);
  }
  if (item.type === "user") {
    // Pi's chat container puts a spacer before a user turn only when something precedes it.
    return spaced(new DeferredComponent((width) => stripZones(new UserMessageComponent(agentDisplayText(item.text), getMarkdownTheme(), 1).render(width))), first);
  }
  if (item.type === "assistant") {
    // Rebuild the minimal assistant shape the native component reads; projection keeps text only.
    // The component adds its own leading spacer, so none is added here.
    const message = { role: "assistant", content: [{ type: "text", text: String(item.text ?? "") }] } as never;
    return new DeferredComponent((width) => stripZones(new AssistantMessageComponent(message, true, getMarkdownTheme(), "Thinking...", 1).render(width)));
  }
  if (nativeTools && (item.type === "tool_call" || item.type === "tool_result")) {
    const card = agentNativeToolComponent(item.type === "tool_call" ? item : undefined, item.type === "tool_result" ? item : result, expanded, nativeTools);
    return spaced(new DeferredComponent((width) => stripZones(card.render(width))), first);
  }
  if (item.type === "tool_call") return toolComponent(item, result, expanded, theme, first);
  if (item.type === "tool_result") return toolComponent(undefined, item, expanded, theme, first);
  return spaced(new DeferredComponent((width) => new Text(historyItemText(item, expanded), 0, 0).render(width)), first);
}

/**
 * Pi renders a call and its result as one card that the result fills in. The panel receives them as
 * two stream entries, so the pair is passed here and drawn together; a lone call or result still
 * renders, which keeps partial histories readable.
 */
function toolComponent(call: AgentHistoryViewItem | undefined, result: AgentHistoryViewItem | undefined, expanded: boolean, theme: Theme, first: boolean): Component {
  const failed = Boolean(result?.isError);
  const name = String(call?.name ?? result?.name ?? "tool");
  const title = `${agentDisplayText(name)}${failed ? " · failed" : ""}`;
  const args = call ? agentDisplayText(call.arguments) : "";
  const output = result ? agentDisplayText(result.text) : "";
  const body = [args, output].filter(Boolean).join("\n");
  const lines = body.split("\n");
  const shown = expanded ? lines : lines.slice(0, 10);
  const hidden = lines.length - shown.length;
  const text = `${theme.fg("toolTitle", theme.bold(title))}\n${theme.fg("toolOutput", shown.join("\n"))}${hidden > 0 ? `\n${theme.fg("muted", `… ${hidden} more lines`)}` : ""}`;
  const card = new Box(1, 1, (content) => theme.bg(failed ? "toolErrorBg" : result ? "toolSuccessBg" : "toolPendingBg", content));
  card.addChild(new DeferredComponent((width) => new Text(text, 0, 0).render(width)));
  return spaced(card, first);
}

function historyItemText(item: AgentHistoryViewItem, expanded: boolean): string {
  const header = `${agentDisplayText(item.type)}${item.name ? ` · ${agentDisplayText(item.name)}` : ""}${expanded && item.timestamp ? ` · ${agentDisplayText(item.timestamp)}` : ""}`;
  if (item.type === "event") return `${header}\n${agentDisplayText(item.event)}${item.state ? ` · ${agentStateLabel(item.state, item.activity)}` : ""}${item.stopReason ? ` · ${agentDisplayText(item.stopReason)}` : ""}${item.error ? `\n${agentDisplayText(item.error)}` : ""}${item.text ? `\n${agentDisplayText(item.text)}` : ""}`;
  return `${header}${item.isError ? " · failed" : ""}\n${agentDisplayText(item.text ?? item.arguments ?? item.event ?? item)}`;
}

/** Leading blank line, matching how Pi separates transcript blocks; the first block needs none. */
function spaced(component: Component, first: boolean): Component {
  if (first) return component;
  const container = new Container();
  container.addChild(new Spacer(1));
  container.addChild(component);
  return container;
}

/** Shell-integration zone markers belong to the main transcript, not to an overlay panel. */
function stripZones(lines: string[]): string[] { return lines.map((line) => line.replace(OSC133, "")); }

/** Defer construction to render time so the entry lays out at the panel's actual width. */
class DeferredComponent implements Component {
  constructor(private readonly renderLines: (width: number) => string[]) {}
  invalidate(): void { /* rebuilt per render; no cached state */ }
  render(width: number): string[] { return this.renderLines(Math.max(1, width)); }
}
