import { visibleWidth } from "@earendil-works/pi-tui";
import type { AgentRecord, MessageRecord } from "../core/types.ts";
import { messageReplyDeadline, watchdogRequests } from "../core/watchdog.ts";
import { agentClipLine, agentDisplayText, agentPreviewText, agentStateLabel } from "./agent-format.ts";

export function agentDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`;
}

/** Receiver-owned reply expectations; outgoing requests are not this agent's work. */
export function agentWatchdogLabel(agentId: string, messages: MessageRecord[], now: number): string {
  const deadlines = watchdogRequests(messages).filter((message) => message.toAgentId === agentId).map(messageReplyDeadline).filter((due): due is number => due !== undefined);
  if (!deadlines.length) return "";
  const remaining = Math.min(...deadlines) - now;
  return ` · WD${deadlines.length > 1 ? `×${deadlines.length}` : ""} ${remaining <= 0 ? "due" : agentDuration(remaining)}`;
}

/** One row: name, model, state, detail, elapsed time, watchdog and queue. */
export function agentRowText(agent: AgentRecord, label: string, prefix: string, width: number, badge: string, watchdog: string, now: number, historical: boolean, publicText?: string, paintState: (text: string) => string = (text) => text): string {
  const clean = (value: string) => agentDisplayText(value).replace(/[\r\n]/g, " ");
  const state = agentStateLabel(agent.state, agent.activity);
  const since = Date.parse(agent.activitySince ?? "");
  const duration = !historical && Number.isFinite(since) ? ` · ${agentDuration(now - since)}` : "";
  const stateText = paintState(` · ${state}`);
  const counters = `${duration}${watchdog}${badge}`;
  const stateAndCounters = `${stateText}${counters}`;
  const room = Math.max(0, width - visibleWidth(prefix + stateAndCounters));
  const name = agentClipLine(label, Math.max(1, room));
  let available = Math.max(0, room - visibleWidth(name));
  const model = agent.model ? ` · ${clean(agent.model.id)}${agent.thinkingLevel ? `/${clean(agent.thinkingLevel)}` : ""}` : "";
  const detail = agent.state === "open" && agent.activity === "tool" && agent.currentTool
    ? ` · ${agentPreviewText(agent.currentTool)}`
    : agent.state === "open" && agent.activity === "generating" && publicText
      ? ` · ${agentPreviewText(publicText)}`
      : "";
  const fit = (text: string): string => {
    if (!text || available < 4) return "";
    const fitted = agentClipLine(text, available).replace(/\s*·\s*$/, "").trimEnd();
    available -= visibleWidth(fitted);
    return fitted;
  };
  const modelText = fit(model);
  const detailText = fit(detail);
  return `${prefix}${name}${modelText}${stateText}${detailText}${counters}`;
}
