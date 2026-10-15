import { ToolExecutionComponent, createBashToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import type { AgentHistoryViewItem } from "./agent-history-view.ts";
import { agentDisplayText } from "./agent-format.ts";
import { agentToolRenderers } from "./agent-renderers.ts";

/** Only known display renderers are reused; no child extension is loaded or executed by the viewer. */
export interface AgentNativeToolContext {
  tui: TUI;
  cwd: string;
  selfId: string;
  agents: { agentId: string; name: string }[];
}

type NativeToolRenderers = NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[4]>;

const builtins = { bash: createBashToolDefinition, read: createReadToolDefinition, write: createWriteToolDefinition,
  edit: createEditToolDefinition, find: createFindToolDefinition, grep: createGrepToolDefinition, ls: createLsToolDefinition };
const coordination = new Set(["agent_create", "agent_send", "agent_read", "agent_list", "agent_status", "agent_interrupt", "agent_close", "agent_resume", "agent_profiles", "agent_config"]);

function displayValue(value: unknown): unknown {
  if (typeof value === "string") return agentDisplayText(value);
  if (Array.isArray(value)) return value.map(displayValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [agentDisplayText(key), displayValue(item)]));
  return value;
}

/** Replay recorded arguments/results into Pi's native tool card, never into a tool's execute method. */
export function agentNativeToolComponent(call: AgentHistoryViewItem | undefined, result: AgentHistoryViewItem | undefined, expanded: boolean, context: AgentNativeToolContext): Component {
  const name = String(call?.name ?? result?.name ?? "tool");
  const factory = Object.hasOwn(builtins, name) ? builtins[name as keyof typeof builtins] : undefined;
  const definition: NativeToolRenderers | undefined = factory?.(context.cwd);
  const renderCall: NativeToolRenderers["renderCall"] = definition?.renderCall
    ? (...[args, theme, renderContext]: Parameters<NonNullable<NativeToolRenderers["renderCall"]>>) => definition.renderCall!(args as never, theme, name === "edit" ? { ...renderContext, argsComplete: false } : renderContext)
    : undefined;
  // edit's live preview reads today's filesystem. History must show only the recorded diff.
  const renderers: ConstructorParameters<typeof ToolExecutionComponent>[4] = definition ? {
    renderShell: definition.renderShell,
    renderCall,
    renderResult: definition.renderResult,
  } : coordination.has(name) ? agentToolRenderers(name, () => context) : undefined;
  const card = new ToolExecutionComponent(agentDisplayText(name), String(call?.toolCallId ?? result?.toolCallId ?? "history"),
    displayValue(call?.arguments ?? {}), { showImages: false }, renderers, context.tui, context.cwd);
  card.setArgsComplete();
  if (result) card.updateResult({ content: [{ type: "text", text: agentDisplayText(result.text ?? "") }], details: displayValue(result.details), isError: Boolean(result.isError) });
  card.setExpanded(expanded);
  return card;
}
