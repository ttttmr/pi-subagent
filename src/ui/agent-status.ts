import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StateCore } from "../core/state.ts";
import { agentExecutionObservation } from "../core/agent-observation.ts";
import { pendingReplyRequests } from "../core/watchdog.ts";

const AGENT_STATUS_KEY = "pi-subagent";

/** Plain-text agent status for RPC hosts; idle is observation, never task completion. */
function formatAgentStatus(state: StateCore, selfId: string): string | undefined {
  const agents = state.getAgents().filter((agent) => agent.agentId !== selfId && agent.parentAgentId !== null && agent.state !== "closed");
  if (!agents.length) return;
  const counts = { active: 0, idle: 0, starting: 0, closing: 0, stopped: 0, unknown: 0 };
  let errors = 0;
  for (const agent of agents) {
    const { status } = agentExecutionObservation(agent.state, agent.activity);
    if (status !== "closed") counts[status]++;
    // These fields persist after recovery; do not label them as current failures.
    if (agent.lastTurnError || agent.lastRuntimeFault) errors++;
  }
  const statusCounts = Object.entries(counts).filter(([, count]) => count > 0).map(([label, count]) => `${count} ${label}`);
  const parts = [statusCounts.length === 1
    ? `Agents: ${statusCounts[0]}`
    : `Agents: ${agents.length} total (${statusCounts.join(", ")})`];
  const treeIds = new Set([selfId, ...agents.map((agent) => agent.agentId)]);
  const pending = pendingReplyRequests(state.getMessages()).filter(({ message }) => !message.peer && treeIds.has(message.fromAgentId) && treeIds.has(message.toAgentId)).length;
  if (pending) parts.push(`Replies: ${pending} pending`);
  if (errors) parts.push(`Error history: ${errors} ${errors === 1 ? "agent" : "agents"}`);
  return parts.join(" | ");
}

/** Publish session-scoped RPC status without constructing TUI components or polling. */
export class AgentStatusController {
  private context?: ExtensionContext;
  private unsubscribe?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private lastText: string | undefined | null = null;

  attach(ctx: ExtensionContext, state: StateCore | undefined, selfId: string, historical: boolean): void {
    this.dispose();
    // Historical forks must not present restored observations as live agents.
    if (ctx.mode !== "rpc" || historical) return;
    this.context = ctx;
    const publish = () => {
      const text = state ? formatAgentStatus(state, selfId) : undefined;
      if (text === this.lastText) return;
      ctx.ui.setStatus(AGENT_STATUS_KEY, text);
      this.lastText = text;
    };
    publish();
    this.unsubscribe = state?.subscribe(() => {
      if (this.timer) return;
      this.timer = setTimeout(() => { this.timer = undefined; publish(); }, 40);
      this.timer.unref?.();
    });
  }

  dispose(): void {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    clearTimeout(this.timer); this.timer = undefined;
    this.context?.ui.setStatus(AGENT_STATUS_KEY, undefined);
    this.context = undefined; this.lastText = null;
  }
}
