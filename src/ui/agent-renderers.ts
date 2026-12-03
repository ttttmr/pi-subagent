import { type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text, type Component } from "@earendil-works/pi-tui";
import { agentContentLines, agentDisplayText, agentLabels, agentStateLabel, withPeerLabels } from "./agent-format.ts";
import { agentMessageLines, type AgentMessageView } from "./agent-messages.ts";
import { agentDuration } from "./agent-row.ts";
import { recipientLooksStalled } from "../core/send-summary.ts";
import { DEFAULT_REPLY_WITHIN_MS, type RecipientSnapshot } from "../core/types.ts";
import { AGENT_MESSAGE_BATCH_TYPE, agentBatchMembers } from "../core/message-batch.ts";
import { DELIVERY_RECEIPT_TYPE, PEER_RESUMED_TYPE, RUNTIME_FAULT_TYPE, TURN_ERROR_TYPE, WATCHDOG_ALERT_TYPE } from "../core/receipt.ts";
import { T3_KEEPALIVE_TYPE } from "../core/t3-keepalive.ts";

function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function textParts(content: unknown): string {
  return typeof content === "string" ? content : Array.isArray(content) ? content.map(record).filter((part) => part.type === "text").map((part) => String(part.text ?? "")).join("\n") : "";
}
type Identity = { selfId: string; agents: { agentId: string; name: string }[] };

/** Output is frame-stable between invalidations; recompute only on invalidate() or width change. */
function cachedLinesComponent(render: (width: number) => string[]): Component {
  let lines: string[] | undefined;
  let linesWidth = -1;
  return {
    invalidate() { lines = undefined; linesWidth = -1; },
    render(width) {
      if (lines !== undefined && linesWidth === width) return lines;
      lines = render(width); linesWidth = width;
      return lines;
    },
  };
}
type Snapshot = { agents?: Identity["agents"]; args?: Record<string, unknown>; labels?: Map<string, string>; selfId?: string; result?: { content: unknown; details?: unknown }; error?: boolean; partial?: boolean };
type RenderContext = { expanded?: boolean; isError?: boolean; state?: Record<string, unknown> };
/** Short human status for an unread send: queued (busy) / unread (idle); terminal statuses stay as-is. */
function sendStatusLabel(status: string, readState: string | undefined): string {
  if (status === "accepted" && readState === "queued") return "queued";
  if (status === "accepted" && readState === "unconfirmed") return "unread";
  return status;
}

/** "running bash · 16h": what the recipient is doing, from the send's recipient snapshot. */
function recipientDoingText(snapshot: Record<string, unknown>): string {
  const what = snapshot.activity === "tool" && typeof snapshot.toolName === "string" ? `running ${agentDisplayText(snapshot.toolName)}` : agentDisplayText(snapshot.activity);
  return typeof snapshot.activityForMs === "number" ? `${what} · ${agentDuration(snapshot.activityForMs)}` : what;
}

function messageView(data: Record<string, unknown>): AgentMessageView {
  return { fromAgentId: String(data.fromAgentId ?? "unknown sender"), toAgentId: String(data.toAgentId ?? "unknown recipient"), text: String(data.text ?? ""), status: String(data.status ?? "unknown"), delivery: data.delivery as string | undefined, messageId: data.messageId as string | undefined, createdAt: data.createdAt as string | undefined, error: data.error as string | undefined };
}

/** One visible history entry; agent messages share the message card layout and accept theme colors. */
export function agentHistoryItemText(item: Record<string, unknown>, expanded: boolean, labels: ReadonlyMap<string, string> = new Map(), width = 100, theme?: Theme): string {
  if (item.type === "agent_message") return agentMessageLines(messageView(item), labels, expanded, width, theme).join("\n");
  const header = `${agentDisplayText(item.type)}${item.name ? ` · ${agentDisplayText(item.name)}` : ""}${expanded && item.timestamp ? ` · ${agentDisplayText(item.timestamp)}` : ""}`;
  if (item.type === "event") return `${header}\n${agentDisplayText(item.event)}${item.state ? ` · ${agentStateLabel(item.state, item.activity)}` : ""}${item.stopReason ? ` · ${agentDisplayText(item.stopReason)}` : ""}${item.error ? `\n${agentDisplayText(item.error)}` : ""}${item.text ? `\n${agentDisplayText(item.text)}` : ""}`;
  if ((item.type === "tool_call" || item.type === "tool_result") && !expanded && !item.isError) return `${header}\n[tool details hidden]`;
  return `${header}${item.isError ? " · failed" : ""}\n${agentDisplayText(item.text ?? item.arguments ?? item.event ?? item)}`;
}

/** Render only visible history; technical tool payloads require explicit expansion. */
export function agentHistoryText(items: readonly Record<string, unknown>[], expanded: boolean, labels: ReadonlyMap<string, string> = new Map(), width = 100): string {
  return items.map((item) => agentHistoryItemText(item, expanded, labels, width)).join("\n\n");
}

/** Calls and results share one component so the transcript contains one immutable receipt. */
export function agentToolRenderers(name: string, identity: () => Identity = () => ({ selfId: "", agents: [] })) {
  const action = name.replace("agent_", "");
  const title = action[0]!.toUpperCase() + action.slice(1);
  const snapshot = (context: RenderContext): Snapshot => {
    if (context.state?.agentSnapshot) return context.state.agentSnapshot as Snapshot;
    const current = identity();
    const labels = agentLabels(current.agents, current.selfId);
    if (current.selfId) labels.set(current.selfId, "Self");
    const value: Snapshot = { selfId: current.selfId, agents: current.agents.map(({ agentId, name }) => ({ agentId, name })), labels };
    if (context.state) context.state.agentSnapshot = value;
    return value;
  };
  const component = (value: Snapshot, expanded: boolean, theme: Theme): Component => {
    let cachedLines: string[] | undefined;
    let cachedWidth = -1;
    return { invalidate() { cachedLines = undefined; cachedWidth = -1; }, render(width) {
    const args = value.args ?? {}, data = record(value.result?.details), agent = record(data.agent ?? data);
    // Reload rebuilds tool components before session_start hydrates the registry.
    // Fill unresolved identities on render; never overwrite a known label or receipt.
    const unresolved = [args.agentId, data.fromAgentId, data.toAgentId].some((id) => typeof id === "string" && !value.labels?.has(id));
    if (!value.selfId || unresolved) {
      const current = identity();
      if (!value.selfId) value.selfId = current.selfId;
      const recovered = agentLabels(current.agents, value.selfId ?? "");
      value.labels ??= new Map();
      for (const [id, label] of recovered) if (!value.labels.has(id)) value.labels.set(id, label);
      if (value.selfId) value.labels.set(value.selfId, "Self");
    }
    const hasResult = value.result !== undefined;
    if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
    // In-flight output may be replaced by the result, but a settled render is stable.
    const done = (lines: string[]): string[] => {
      if (value.selfId && !unresolved && hasResult) { cachedLines = lines; cachedWidth = width; }
      return lines;
    };
    const labels = new Map(value.labels);
    const label = (id: unknown, fallback?: unknown) => labels.get(String(id)) ?? agentDisplayText(fallback ?? id ?? "Agent");
    const closedAgent = action === "close" && Array.isArray(data.agents) && data.agents.length === 1 ? record(data.agents[0]) : {};
    const target = label(agent.agentId ?? args.agentId ?? closedAgent.agentId, agent.name ?? args.name ?? closedAgent.name);
    if (action === "send") {
      const message = messageView({ fromAgentId: value.selfId || "Self", toAgentId: args.agentId, text: args.text, delivery: args.delivery, status: value.result ? "unknown" : "sending", ...data });
      if (value.selfId) labels.set(value.selfId, "Self");
      // An explicit peer marker on the receipt, never "not in the tree": a tree Agent may simply not be hydrated yet.
      const peer = record(data.peer);
      if (typeof peer.agentId === "string") withPeerLabels(labels, [{ peer: { agentId: peer.agentId, ...(typeof peer.name === "string" ? { name: peer.name } : {}) } }]);
      if (value.error) { message.status = "failed"; message.error = textParts(value.result?.content); }
      // Human view: who → whom, a plain status, and one hint line only when the wait needs attention.
      // The agent gets its own factual summary in the model-visible text, not here.
      const readState = typeof data.readState === "string" ? data.readState : undefined;
      if (value.result && !value.error) message.status = sendStatusLabel(message.status, readState);
      const lines = agentMessageLines(message, labels, expanded, width, theme);
      const recipient = record(data.recipient);
      const recipientName = label(message.toAgentId);
      if (readState === "queued" && typeof recipient.activity === "string") {
        const stalled = recipientLooksStalled(recipient as unknown as RecipientSnapshot);
        lines.push(...agentContentLines(stalled
          ? theme.fg("warning", `${recipientName} has been ${recipientDoingText(recipient)} — possibly stuck; it reads this after that tool returns.`)
          : theme.fg("dim", `${recipientName} is ${recipientDoingText(recipient)}; it reads this when free.`), width));
      } else if (readState === "queued") lines.push(...agentContentLines(theme.fg("dim", `${recipientName} is busy; it reads this when free.`), width));
      else if (readState === "unconfirmed") lines.push(...agentContentLines(theme.fg("warning", `${recipientName} is idle but has not read this yet.`), width));
      if (expanded && value.result) {
        const expects = args.expectsReply === true || data.expectsReply === true;
        const within = typeof args.replyWithinMs === "number" ? args.replyWithinMs : typeof data.replyWithinMs === "number" ? data.replyWithinMs : undefined;
        lines.push(...agentContentLines(theme.fg("dim", `Reply: ${expects ? `expected within ${agentDuration(within ?? DEFAULT_REPLY_WITHIN_MS)}` : "not requested"}`), width));
      }
      if (value.result && !Object.keys(data).length && !value.error) lines.push(...agentContentLines(agentDisplayText(textParts(value.result.content)), width));
      if (expanded && value.result) lines.push(...agentContentLines(theme.fg("dim", `Result snapshot\n${agentDisplayText(data)}`), width));
      return value.selfId && !unresolved ? done(lines) : lines;
    }
    let status = value.result ? value.partial ? "loading" : "" : ({ create: "creating", config: "configuring", read: "reading", list: "loading", peers: "discovering", status: "checking", interrupt: "interrupting", close: "closing", resume: "resuming" }[action] ?? "loading");
    let body = "";
    if (value.error) { status = "failed"; body = textParts(value.result?.content) || agentDisplayText(data.error ?? data); }
    else if (value.result) {
      if (!Object.keys(data).length) body = textParts(value.result.content) || "No output";
      else if (["create", "config", "status", "resume"].includes(action)) {
        status = agentStateLabel(agent.state, agent.activity);
        const model = record(agent.model);
        const config = ["create", "config"].includes(action) ? [
          ...(model.id ? [`Model: ${model.provider ? `${agentDisplayText(model.provider)}/` : ""}${agentDisplayText(model.id)}`] : []),
          ...(agent.thinkingLevel ? [`Thinking: ${agentDisplayText(agent.thinkingLevel)}`] : []),
        ].join(" · ") : "";
        body = [config, ...(agent.stopReason ? [agentDisplayText(agent.stopReason)] : []), ...(data.message ? [agentMessageLines(messageView({ text: args.message, ...record(data.message) }), new Map([...labels, [String(agent.agentId), target]]), expanded, width, undefined, action === "create").join("\n")] : [])].filter(Boolean).join("\n");
      }
      else if (action === "interrupt") { status = data.accepted ? "accepted" : "not accepted"; body = data.error ? agentDisplayText(data.error) : ""; }
      else if (action === "close") {
        const closed = Array.isArray(data.agents) ? data.agents.map(record) : [];
        status = closed.length === 1 ? agentStateLabel(closed[0]!.state, closed[0]!.activity) : "";
        body = closed.length === 1 ? "" : closed.map((item) => `${label(item.agentId, item.name)} · ${agentStateLabel(item.state, item.activity)}`).join("\n");
      } else if (action === "list") {
        const self = record(data.self), parent = record(data.parent), children = Array.isArray(data.agents) ? data.agents.map(record) : [];
        const all = [self, ...(data.parent ? [parent] : []), ...children];
        const listLabels = agentLabels(all.map((item) => ({ agentId: String(item.agentId), name: String(item.name ?? "Agent") })), String(self.agentId));
        const states = Array.isArray(args.states) ? args.states.map(String) : [];
        const excluded = Array.isArray(args.excludeStates) ? args.excludeStates.map(String) : [];
        const filters = [states.join(", "), ...(excluded.length ? [`not ${excluded.join(", ")}`] : [])].filter(Boolean).join(" · ");
        body = [...(data.parent ? [`${listLabels.get(String(parent.agentId))} (parent) · ${agentStateLabel(parent.state, parent.activity)}`] : []), `${data.parent ? "└─ " : ""}Self`, ...children.map((item, index) => `${data.parent ? "   " : ""}${item.relation === "descendant" ? "  " : ""}${index === children.length - 1 ? "└─" : "├─"} ${listLabels.get(String(item.agentId))} · ${agentStateLabel(item.state, item.activity)}`), ...(filters ? [`filter · ${filters}`] : []), ...(data.hasMore ? ["… continue with page"] : [])].join("\n");
      } else if (action === "peers") {
        const peers = Array.isArray(data.peers) ? data.peers.map(record) : [];
        body = peers.length ? peers.map((peer) => [`${agentDisplayText(peer.name ?? "peer")} · ${peer.ready ? "ready" : "not ready"}${peer.activity ? ` · ${agentDisplayText(peer.activity)}` : ""}`, ...(expanded ? [`ID: ${agentDisplayText(peer.agentId)}`, ...(peer.cwd ? [`cwd: ${agentDisplayText(peer.cwd)}`] : []), `pid: ${agentDisplayText(peer.pid)}`] : [])].join("\n")).join("\n") : "No other roots found";
      } else if (action === "read") body = agentHistoryText(Array.isArray(data.items) ? data.items.map(record) : [], expanded, labels, width) || "No entries on this page";
      else if (action === "profiles") {
        const detail = record(data.profile), profiles = Array.isArray(data.profiles) ? data.profiles.map(record) : [];
        if (detail.name) {
          const meta = [agentDisplayText(detail.name), ...(detail.description ? [agentDisplayText(detail.description)] : []), ...(detail.model ? [`Model: ${agentDisplayText(detail.model)}`] : []), ...(detail.thinking ? [`Thinking: ${agentDisplayText(detail.thinking)}`] : []), ...(detail.path ? [agentDisplayText(detail.path)] : [])].join(" · ");
          body = [meta, ...(detail.prompt ? [agentDisplayText(detail.prompt)] : [])].join("\n");
        } else body = profiles.length ? profiles.map((profile) => [agentDisplayText(profile.name), ...(profile.description ? [agentDisplayText(profile.description)] : []), ...(profile.model ? [`Model: ${agentDisplayText(profile.model)}`] : []), ...(profile.thinking ? [`Thinking: ${agentDisplayText(profile.thinking)}`] : [])].join(" · ")).join("\n") : "No profiles";
      }
      else if (action === "models") {
        const models = Array.isArray(data.models) ? data.models.map(record) : [];
        const costText = (cost: Record<string, unknown>) => typeof cost.input === "number" || typeof cost.output === "number" ? ` · $${agentDisplayText(cost.input ?? 0)}/$${agentDisplayText(cost.output ?? 0)}/M` : "";
        body = models.length ? models.map((model) => `${agentDisplayText(model.ref)}${model.scoped ? " · scoped" : ""}${model.current ? " · current" : ""}${model.name ? ` · ${agentDisplayText(model.name)}` : ""}${model.reasoning === true ? " · reasoning" : ""}${model.thinkingLevel ? ` · thinking ${agentDisplayText(model.thinkingLevel)}` : ""}${typeof model.contextWindow === "number" ? ` · ${Math.round(Number(model.contextWindow) / 1000)}k ctx` : ""}${costText(record(model.cost))}`).join("\n") : "No models";
      }
      else body = agentDisplayText(data);
    }
    const initial = action === "create" ? record(data.message) : {};
    const heading = `${title}${action === "list" || action === "profiles" || action === "peers" || action === "models" ? "" : ` ${target}`}${status ? ` · ${status}` : ""}${initial.status ? ` · ${agentDisplayText(initial.status)}` : ""}`;
    const lines = [...agentContentLines(theme.fg(value.error || initial.status === "failed" ? "error" : initial.status === "unknown" ? "warning" : "accent", heading), width), ...(body ? agentContentLines(agentDisplayText(body), width, expanded || value.error || data.message ? Infinity : 7) : [])];
    if (action === "read" && data.hasMore) lines.push(...agentContentLines(theme.fg("dim", "… continue with page"), width));
    if (expanded) lines.push(...agentContentLines(theme.fg("dim", `\nCall details\n${agentDisplayText(args)}${value.result ? `\nResult snapshot\n${agentDisplayText(data)}` : ""}`), width));
    return done(lines);
    } };
  };
  return {
    renderCall(args: unknown, theme: Theme, context: RenderContext): Component {
      const value = snapshot(context); value.args = args as Record<string, unknown>;
      return component(value, !!context.expanded, theme);
    },
    renderResult(result: { content: unknown; details?: unknown }, options: { expanded: boolean; isPartial: boolean }, theme: Theme, context: RenderContext): Component {
      const value = snapshot(context); value.result = result; value.error = !!context.isError; value.partial = options.isPartial;
      const created = record(record(result.details).agent);
      if (action === "create" && typeof created.agentId === "string" && typeof created.name === "string") {
        const agents = [...(value.agents ?? []).filter((agent) => agent.agentId !== created.agentId), { agentId: created.agentId, name: created.name }];
        value.labels = agentLabels(agents, value.selfId ?? "");
        if (value.selfId) value.labels.set(value.selfId, "Self");
      }
      return context.state && value.args ? { invalidate() {}, render: () => [] } : component(value, options.expanded, theme);
    },
  };
}

/** Every session that carries coordination messages renders them the same way. */
export function registerCoordinationMessageRenderers(pi: ExtensionAPI): void {
  type Renderer = Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
  const renderers = new Map<string, Renderer>();
  const registration: Pick<ExtensionAPI, "registerMessageRenderer"> = { registerMessageRenderer(type, renderer) { renderers.set(type, renderer as Renderer); pi.registerMessageRenderer(type, renderer); } };
  registerAgentMessageRenderer(registration);
  registerDeliveryReceiptRenderer(registration);
  registerTurnErrorRenderer(registration);
  registerRuntimeFaultRenderer(registration);
  registerWatchdogAlertRenderer(registration);
  registerPeerResumedRenderer(registration);
  pi.registerMessageRenderer(AGENT_MESSAGE_BATCH_TYPE, (message, options, theme) => {
    const container = new Container();
    for (const member of agentBatchMembers(message)) {
      if (!member.display) continue;
      const renderer = renderers.get(member.customType);
      container.addChild(renderer?.({ ...member, role: "custom", timestamp: message.timestamp }, options, theme)
        ?? new Text(agentDisplayText(member.content), 1, 1));
    }
    return container;
  });
}

/** Turn-end error notifications share the arrival card frame; identifiers and the reason only. */
export function registerTurnErrorRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(TURN_ERROR_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const childAgentId = String(details.childAgentId ?? "unknown agent");
    const error = String(details.error ?? "no reason recorded");
    const observedAt = String(details.observedAt ?? "");
    // System sends this notification on the child's behalf; the body keeps the child's identity.
    const view = messageView({ fromAgentId: "System", toAgentId: String(details.toAgentId ?? "Self"), status: "failed", text: `${String(details.childName ?? childAgentId)} turn ended with an error`, error: `${error} · ${observedAt}` });
    const labels = agentLabels([{ agentId: view.toAgentId, name: "Self" }], view.toAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** Runtime faults share the incoming-arrival card frame while preserving the deterministic code and phase. */
export function registerRuntimeFaultRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(RUNTIME_FAULT_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const childAgentId = String(details.childAgentId ?? "unknown agent");
    const code = String(details.code ?? "RUNTIME_FAULT");
    const phase = String(details.phase ?? "unknown");
    const fault = String(details.message ?? "no reason recorded");
    const observedAt = String(details.observedAt ?? "");
    const view = messageView({ fromAgentId: "System", toAgentId: String(details.toAgentId ?? "Self"), status: "failed", text: `${String(details.childName ?? childAgentId)} runtime fault · ${code} [${phase}]`, error: `${fault} · ${observedAt}` });
    const labels = agentLabels([{ agentId: view.toAgentId, name: "Self" }], view.toAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** Watchdog alerts share the arrival card frame; they describe a sender-set bound, not a failure. */
export function registerWatchdogAlertRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(WATCHDOG_ALERT_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const childAgentId = String(details.childAgentId ?? "unknown agent");
    const alertKind = String(details.alertKind ?? "overdue");
    const text = String(details.message ?? "no detail recorded");
    const observedAt = String(details.observedAt ?? "");
    const view = messageView({ fromAgentId: "System", toAgentId: String(details.toAgentId ?? "Self"), status: "failed", text: `${String(details.childName ?? childAgentId)} ${alertKind} · did not reply in time`, error: `${text} · ${observedAt}` });
    const labels = agentLabels([{ agentId: view.toAgentId, name: "Self" }], view.toAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** Terminal outcome receipts share the incoming-arrival card frame; identifiers only, never the body. */
export function registerPeerResumedRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(PEER_RESUMED_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const peerAgentId = String(details.peerAgentId ?? "unknown peer");
    const observedAt = String(details.observedAt ?? "");
    const pending = Array.isArray(details.pendingMessageIds) ? details.pendingMessageIds.length : 0;
    const view = messageView({
      fromAgentId: "System", toAgentId: String(details.toAgentId ?? "Self"), status: "delivered",
      text: `${String(details.peerName ?? peerAgentId)} resumed · ${pending} pending request${pending === 1 ? "" : "s"} still awaiting a reply`,
      error: observedAt ? `back online · ${observedAt}` : undefined,
    });
    const labels = agentLabels([{ agentId: view.toAgentId, name: "Self" }], view.toAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** T3 host keepalive pulse; routine liveness reminder rather than a timeout or fault. */
export function registerT3KeepaliveRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(T3_KEEPALIVE_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const observedAt = typeof details.observedAt === "string" && details.observedAt ? details.observedAt : undefined;
    const agents = Array.isArray(details.agents) ? details.agents : [];
    const summary = agents.length
      ? `T3 keepalive · ${agents.length} active or reply-pending subagent${agents.length === 1 ? "" : "s"}${observedAt ? ` · ${observedAt}` : ""}`
      : textParts(message.content);
    const body = options.expanded ? (textParts(message.content) || summary) : summary;
    const view = messageView({
      fromAgentId: "System",
      toAgentId: String(details.rootAgentId ?? "Self"),
      status: "delivered",
      text: body,
      createdAt: observedAt,
    });
    const labels = agentLabels([{ agentId: view.toAgentId, name: "Self" }], view.toAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** Terminal outcome receipts share the incoming-arrival card frame; identifiers only, never the body. */
export function registerDeliveryReceiptRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer(DELIVERY_RECEIPT_TYPE, (message, options, theme) => {
    const details = record(message.details);
    const outcome = String(details.outcome ?? "delivered");
    const observedAt = String(details.observedAt ?? "");
    const error = typeof details.error === "string" ? details.error : undefined;
    const fromAgentId = String(details.fromAgentId ?? "unknown sender"), toAgentId = String(details.peerAgentId ?? "unknown recipient");
    const view = messageView({
      fromAgentId, toAgentId, status: outcome, messageId: details.messageId === undefined ? undefined : String(details.messageId),
      text: outcome === "delivered" ? `read at ${observedAt}` : `${error ?? "no reason recorded"} · ${observedAt}`,
    });
    // Self is the sender here, unlike an arrival where Self is the recipient.
    const labels = agentLabels([
      { agentId: fromAgentId, name: String(details.senderName ?? fromAgentId) },
      { agentId: toAgentId, name: String(details.peerName ?? toAgentId) },
    ], fromAgentId);
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}

/** Actual arrivals only; display changes never inject an additional model message. */
export function registerAgentMessageRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">): void {
  pi.registerMessageRenderer("pi-subagent-message", (message, options, theme) => {
    const details = record(message.details), content = textParts(message.content);
    const prefix = `[From Agent ${String(details.fromAgentId)}]\n`;
    const view = messageView({ ...details, status: "delivered", text: content.startsWith(prefix) ? content.slice(prefix.length) : content });
    const labels = agentLabels([{ agentId: view.fromAgentId, name: String(details.fromAgentName ?? "Agent") }, { agentId: view.toAgentId, name: String(details.toAgentName ?? "Self") }], view.toAgentId);
    const peer = record(details.peer);
    if (typeof peer.agentId === "string") labels.set(peer.agentId, withPeerLabels(new Map(), [{ peer: { agentId: peer.agentId, ...(typeof peer.name === "string" ? { name: peer.name } : {}) } }]).get(peer.agentId)!);
    // Pi's custom renderer replaces its default box, unlike tool renderers.
    const card = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    card.addChild(cachedLinesComponent((width) => agentMessageLines(view, labels, options.expanded, width, theme)));
    return card;
  });
}
