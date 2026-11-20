import { randomUUID } from "node:crypto";
import { sendToolResult } from "./core/send-summary.ts";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentCreateParameters, AgentSendParameters, AgentReadParameters, AgentListParameters, AgentProfilesParameters, AgentModelsParameters, AgentConfigParameters, AgentIdParameters, AgentStatusParameters, dropReplyWithinMsWithoutExpectsReply, normalizeAgentArgs, parseModel, prepareAgentArgs, agentMessageText, childSessionName } from "./tool-contract.ts";
import { BridgeClient } from "./bridge/server.ts";
import type { BridgeMessage } from "./bridge/protocol.ts";
import { agentDeliveryMessageIds } from "./core/message-batch.ts";
import { MessageBox } from "./core/message-box.ts";
import { depositMessageBoxHandoff, reconcileMessageBox, registerMessageBoxLifecycle, takeMessageBoxHandoff } from "./core/message-box-lifecycle.ts";
import { ParentWatchdog } from "./lifecycle/watchdog.ts";
import { getProcessIdentity } from "./lifecycle/process-identity.ts";
import { DELIVERY_RECEIPT_TYPE, RUNTIME_FAULT_TYPE, TURN_ERROR_TYPE, WATCHDOG_ALERT_TYPE, outcomeReceiptMessage, runtimeFaultMessage, turnErrorMessage, watchdogAlertMessage } from "./core/receipt.ts";
import { BRIDGE_INTERRUPT_TIMEOUT_MS, BRIDGE_REQUEST_TIMEOUT_MS, CHILD_RELOAD_COMMAND, CHILD_RELOAD_FAILED_PREFIX } from "./core/types.ts";
import type { AgentActivity, AgentState } from "./core/types.ts";
import { agentToolRenderers, registerCoordinationMessageRenderers } from "./ui/agent-renderers.ts";

/** Frames a child generation queued for its parent, carried to its next generation (plain data). */
const OUTBOUND_HANDOFF_KEY = Symbol.for("pi-subagents.child-outbound-handoff");
function depositOutboundHandoff(agentId: string, frames: readonly BridgeMessage[]): void {
  if (!frames.length) return;
  const holder = globalThis as unknown as Record<symbol, Record<string, BridgeMessage[]> | undefined>;
  (holder[OUTBOUND_HANDOFF_KEY] ??= {})[agentId] = JSON.parse(JSON.stringify(frames)) as BridgeMessage[];
}
function takeOutboundHandoff(agentId: string): BridgeMessage[] {
  const store = (globalThis as unknown as Record<symbol, Record<string, BridgeMessage[]> | undefined>)[OUTBOUND_HANDOFF_KEY];
  const frames = store?.[agentId] ?? [];
  if (store) delete store[agentId];
  return frames;
}

async function waitForBridgeResult<T>(result: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return result;
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("PI_SUBAGENT_REQUEST_CANCELLED: inspect state before retrying"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([result, aborted]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** Loads only inside an explicitly launched child Pi RPC process. */
export default function childExtension(pi: ExtensionAPI): void {
  const agentId = process.env.PI_SUBAGENT_AGENT_ID;
  const parentAgentId = process.env.PI_SUBAGENT_PARENT_AGENT_ID;
  const name = process.env.PI_SUBAGENT_AGENT_NAME;
  const parentPid = Number(process.env.PI_SUBAGENT_PARENT_PID);
  const bridgePath = process.env.PI_SUBAGENT_BRIDGE_PATH;
  const bridgeSecret = process.env.PI_SUBAGENT_BRIDGE_SECRET;
  const parentIdentity = process.env.PI_SUBAGENT_PARENT_IDENTITY;
  if (!agentId || !parentAgentId || !name || !Number.isInteger(parentPid) || !bridgePath || !bridgeSecret || !parentIdentity) {
    throw new Error("PI_SUBAGENT_CHILD_CONFIG_MISSING: child extension requires bound agent, parent, bridge, and identity");
  }
  // Children are full Pi sessions; injected coordination messages render exactly as in the root.
  registerCoordinationMessageRenderers(pi);
  // The child has no registry, so it knows itself by name and falls back to IDs for peers.
  const identity = () => ({ selfId: agentId, agents: [{ agentId, name }] });

  let bridge: BridgeClient | undefined;
  let watchdog: ParentWatchdog | undefined;
  /** Last-mile coalescing for everything injected into this child session. */
  let box: MessageBox | undefined;
  registerMessageBoxLifecycle(pi, () => box);
  let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
  let shuttingDown = false;
  const requests = new Map<string, (message: Extract<BridgeMessage, { type: "child_result" }>) => void>();
  async function request(message: Extract<BridgeMessage, { type: "child_action" | "child_create" }>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!bridge) throw new Error("PI_SUBAGENT_BRIDGE_UNAVAILABLE");
    let timer: ReturnType<typeof setTimeout> | undefined;
    // An interrupt waits for the target to drain its queue, which can far outlast an ordinary
    // request; a shorter budget would report a timeout for a pause that already took effect.
    const timeoutMs = message.type === "child_action" && message.action === "interrupt" ? BRIDGE_INTERRUPT_TIMEOUT_MS : BRIDGE_REQUEST_TIMEOUT_MS;
    try {
      const response = new Promise<Extract<BridgeMessage, { type: "child_result" }>>((resolve, reject) => {
        requests.set(message.requestId, resolve);
        timer = setTimeout(() => reject(new Error("PI_SUBAGENT_REQUEST_UNKNOWN: request timed out; inspect state before retrying")), timeoutMs);
      });
      bridge.send(message);
      const result = await waitForBridgeResult(response, signal);
      if (!result.ok) throw new Error(result.error ?? "PI_SUBAGENT_REQUEST_FAILED");
      return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }], details: result.data };
    } finally { clearTimeout(timer); requests.delete(message.requestId); }
  }
  const messageResults = new Map<string, (message: Extract<BridgeMessage, { type: "message_result" }>) => void>();

  /**
   * Reload requested by the root after its own reload. Waits for this session to go idle, asks the root
   * to hold frames for this Agent (after its ack nothing new arrives), waits for idle again, hands the
   * inbox's uncommitted items to the next generation as plain data, then reloads; the next generation
   * reconnects with the same credentials and takes the items back. Failures surface to the root as a
   * prefixed notify, which it records as a runtime fault.
   */
  let reloadInFlight = false;
  const reloadSelf = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (reloadInFlight) return;
    reloadInFlight = true;
    const fail = (reason: unknown) => ctx.ui.notify(`${CHILD_RELOAD_FAILED_PREFIX} ${reason instanceof Error ? reason.message : String(reason)}`, "error");
    try {
      await ctx.waitForIdle();
      // The request follows a root reload; the root may even reload again meanwhile. Retry the handshake
      // while the link is merely reconnecting.
      let acknowledged = false;
      for (let attempt = 0; attempt < 5 && !acknowledged && !shuttingDown; attempt++) {
        if (!(await bridge?.waitUntilConnected())) break;
        acknowledged = (await bridge?.beginSelfReload()) ?? false;
      }
      if (shuttingDown) return;
      if (!acknowledged) { fail("parent did not acknowledge the reload"); return; }
      // Frames that arrived before the ack may have started a turn; nothing new arrives after it.
      for (let attempt = 1; ; attempt++) {
        await ctx.waitForIdle();
        const current = box;
        reconcileMessageBox(current, ctx);
        const inbox = current?.takeForHandoff();
        if (inbox) depositMessageBoxHandoff(agentId, inbox);
        try { await ctx.reload(); return; }
        catch (error) {
          // Not reloaded: this generation keeps its inbox.
          const restored = takeMessageBoxHandoff(agentId);
          box = createBox(ctx);
          if (restored) box.restore(restored);
          if (attempt < 5 && !shuttingDown && /Wait for/.test(String(error))) continue;
          bridge?.cancelSelfReload();
          fail(error);
          return;
        }
      }
    } finally { reloadInFlight = false; }
  };
  const createBox = (ctx: ExtensionContext): MessageBox => new MessageBox((payload, options) => pi.sendMessage(payload, options), {
    isIdle: () => ctx.isIdle(),
    onConsumed: (payload) => {
      for (const messageId of agentDeliveryMessageIds(payload)) bridge?.send({
        type: "delivered", messageId, agentId,
        sessionFile: ctx.sessionManager.getSessionFile(), observedAt: new Date().toISOString(),
      });
    },
  });
  pi.registerCommand(CHILD_RELOAD_COMMAND, {
    description: "Reload this subagent's extensions and resources (sent by the parent after it reloads)",
    // The RPC prompt that carries this command returns at once; the reload waits for the turn to end.
    handler: async (_args, ctx) => { void reloadSelf(ctx); },
  });

  pi.on("session_start", async (event, ctx) => {
    if (pi.getSessionName() !== childSessionName(name)) pi.setSessionName(childSessionName(name));
    const parentLost = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Shutdown can be deferred by an active tool; the in-process bound survives
      // session_shutdown and needs no guardian or external cleanup process.
      forceExitTimer ??= setTimeout(() => process.exit(70), 1_000);
      for (const [requestId, resolve] of requests) resolve({ type: "child_result", requestId, ok: false, error: "PI_SUBAGENT_PARENT_DISCONNECTED" });
      for (const [messageId, resolve] of messageResults) resolve({ type: "message_result", messageId, status: "unknown", error: "PI_SUBAGENT_PARENT_DISCONNECTED" });
      ctx.abort();
      ctx.shutdown();
    };
    box?.dispose();
    box = createBox(ctx);
    // After this session's own reload: the previous generation's uncommitted inbox, as plain data.
    const inbox = event.reason === "reload" ? takeMessageBoxHandoff(agentId) : undefined;
    // Restore before connecting, so the previous generation's items stay ahead of anything the parent
    // replays on reconnect; inject nothing until the link is back (delivered frames need it).
    box.hold();
    if (inbox) box.restore(inbox);
    watchdog = new ParentWatchdog({ parentPid, expectedIdentity: parentIdentity, onParentExit: parentLost });
    watchdog.start();
    // An announced parent reload keeps this process: reconnect while the parent process is still alive.
    bridge = new BridgeClient(bridgePath, agentId, bridgeSecret, process.env.PI_SUBAGENT_CONNECTION_ID, {
      canReconnect: () => !shuttingDown && getProcessIdentity(parentPid) === parentIdentity,
    });
    bridge.onDisconnect(parentLost);
    bridge.onMessage((message) => {
      if (message.type === "message_result") messageResults.get(message.messageId)?.(message);
      if (message.type === "child_result") requests.get(message.requestId)?.(message);
      if (message.type === "inbound_message") {
        // Business delivery from the parent; the ack is the queue acknowledgement the
        // sender waits on, so it only goes out once the message box accepts the item.
        if (message.toAgentId !== agentId || shuttingDown) {
          try { bridge?.send({ type: "inbound_result", messageId: message.messageId, accepted: false, error: "PI_SUBAGENT_MESSAGE_INVALID: invalid message target or the session is shutting down" }); } catch { /* best-effort */ }
          return;
        }
        try {
          // Enqueue is the acceptance point: the ack tells the parent the message entered
          // the inbound pipeline; the session read still arrives via the delivered event
          // once the batch is injected and flushed. A missing box means the session never
          // started, so refuse instead of pretending to accept.
          if (!box) throw new Error("PI_SUBAGENT_MESSAGE_BOX_UNAVAILABLE");
          box.enqueue({
            message: {
              customType: "pi-subagent-message",
              content: agentMessageText(message.fromAgentId, message.text, { messageId: message.messageId, createdAt: message.createdAt, expectsReply: message.expectsReply, ...(message.replyWithinMs === undefined ? {} : { replyWithinMs: message.replyWithinMs }), ...(message.replyToMessageId === undefined ? {} : { replyToMessageId: message.replyToMessageId }) }),
              display: false,
              details: { messageId: message.messageId, fromAgentId: message.fromAgentId, toAgentId: message.toAgentId, delivery: message.delivery, createdAt: message.createdAt, expectsReply: message.expectsReply, ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}), ...(message.replyWithinMs === undefined ? {} : { replyWithinMs: message.replyWithinMs }) },
            },
            deliverAs: message.delivery,
          });
          bridge?.send({ type: "inbound_result", messageId: message.messageId, accepted: true });
        } catch (error) {
          try { bridge?.send({ type: "inbound_result", messageId: message.messageId, accepted: false, error: String(error) }); } catch { /* best-effort */ }
        }
      }
      if (message.type === "close_request") {
        // Same teardown the retired /pi_subagent_close command performed.
        shuttingDown = true;
        box?.dispose();
        watchdog?.stop();
        bridge?.send({ type: "close", agentId, reason: "normal" });
        bridge?.close();
        ctx.shutdown();
      }
      if (message.type === "delivery_receipt" && message.toAgentId === agentId) {
        // Identifier-only outcome that wakes the sender's own session.
        try {
          const { content, details } = outcomeReceiptMessage({ toAgentId: message.toAgentId, peerAgentId: message.peerAgentId, messageId: message.messageId, outcome: message.outcome, observedAt: message.observedAt, ...(message.senderName ? { senderName: message.senderName } : {}), ...(message.peerName ? { peerName: message.peerName } : {}), ...(message.error ? { error: message.error } : {}) });
          box?.enqueue({ message: { customType: DELIVERY_RECEIPT_TYPE, content, display: true, details }, deliverAs: "followUp" });
        } catch { /* best-effort */ }
      }
      if (message.type === "turn_error" && message.toAgentId === agentId) {
        // A descendant's settled turn ended with a model/provider error; wake this
        // session so it can nudge or inspect instead of waiting for a silent child.
        try {
          const { content, details } = turnErrorMessage(message);
          box?.enqueue({ message: { customType: TURN_ERROR_TYPE, content, display: true, details }, deliverAs: "followUp" });
        } catch { /* best-effort */ }
      }
      if (message.type === "runtime_fault" && message.toAgentId === agentId) {
        // Runtime/protocol evidence is distinct from a behavior-policy alert.
        try {
          const { content, details } = runtimeFaultMessage(message);
          box?.enqueue({ message: { customType: RUNTIME_FAULT_TYPE, content, display: true, details }, deliverAs: "followUp" });
        } catch { /* best-effort */ }
      }
      if (message.type === "watchdog_alert" && message.toAgentId === agentId) {
        // A delegated message exceeded its completion bound; wake this session so
        // it can nudge, inspect, or wait — the alert never acts on the child.
        try {
          const { content, details } = watchdogAlertMessage({ ...message, activity: message.activity as AgentActivity | undefined, agentState: message.agentState as AgentState | undefined });
          box?.enqueue({ message: { customType: WATCHDOG_ALERT_TYPE, content, display: true, details }, deliverAs: "followUp" });
        } catch { /* best-effort */ }
      }
    });
    // After a self-reload the parent may be reloading as well, so a missing socket is retried while it
    // lives; a final failure fires parentLost, never a child left running without its parent link.
    if (event.reason === "reload") bridge.preloadOutbound(takeOutboundHandoff(agentId));
    await bridge.connect(undefined, { retry: event.reason === "reload" });
    box.release();
  });

  pi.registerTool({
    ...agentToolRenderers("agent_send", identity),
    name: "agent_send",
    label: "Send Agent Message",
    description: "Send text to an ancestor or descendant. delivery chooses when the recipient sees it relative to its current work: steer is for messages that expire if late (corrections, added constraints, reprioritization) and reaches a busy recipient at its next safe boundary without aborting a running tool; followUp (default) is for next-turn messages (new work, follow-ups, reports) and waits for the recipient's whole turn to end, so a long-running turn delays it indefinitely. When unsure, prefer steer — a late steer is noise, a late followUp can be wasted work. Waits up to ~5s for a read acknowledgement; an unread send to a descendant also returns recipient (state, activity, toolName, activityForMs = how long that activity has lasted) — a long-running tool means it will not read until that tool returns; inspect details with agent_status. readState: read, queued (recipient busy), or unconfirmed (idle recipient did not flush it). Set expectsReply to request a correlated reply and create a watchdog; replyWithinMs is the reply timeout (1min–24h, default 20min). Progress reports omit replyToMessageId; a final reply names the request message ID to clear its watchdog. If your tool schema forces a value for an optional field, pass null, \"\", or a blank string to mean omitted — never fabricate an ID.",
    parameters: AgentSendParameters,
    prepareArguments: prepareAgentArgs("agent_send"),
    execute: async (_toolCallId, params, signal) => {
      signal?.throwIfAborted();
      if (!bridge) throw new Error("PI_SUBAGENT_BRIDGE_UNAVAILABLE: child bridge is not connected");
      const messageId = randomUUID();
      const result = new Promise<Extract<BridgeMessage, { type: "message_result" }>>((resolve) => messageResults.set(messageId, resolve));
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const cleaned = dropReplyWithinMsWithoutExpectsReply(normalizeAgentArgs("agent_send", params as Record<string, unknown>));
        bridge.send({ type: "message", messageId, fromAgentId: agentId, toAgentId: cleaned.agentId as string, text: cleaned.text as string, delivery: (cleaned.delivery as "steer" | "followUp" | undefined) ?? "followUp", ...(cleaned.expectsReply === undefined ? {} : { expectsReply: cleaned.expectsReply as boolean }), ...(cleaned.replyToMessageId ? { replyToMessageId: cleaned.replyToMessageId as string } : {}), ...(cleaned.replyWithinMs === undefined ? {} : { replyWithinMs: cleaned.replyWithinMs as number }) });
        const outcome = await waitForBridgeResult(Promise.race([
          result,
          new Promise<Extract<BridgeMessage, { type: "message_result" }>>((resolve) => { timer = setTimeout(() => resolve({ type: "message_result", messageId, status: "unknown", error: "PI_SUBAGENT_MESSAGE_RESULT_TIMEOUT: message result timed out" }), 30_000); }),
        ]), signal);
        return sendToolResult(outcome, { delivery: (cleaned.delivery as "steer" | "followUp" | undefined) ?? "followUp", expectsReply: cleaned.expectsReply === true, ...(cleaned.replyWithinMs === undefined ? {} : { replyWithinMs: cleaned.replyWithinMs as number }) });
      } finally {
        clearTimeout(timer);
        messageResults.delete(messageId);
      }
    },
  });

  pi.registerTool({ ...agentToolRenderers("agent_create", identity), name: "agent_create", label: "Create Agent", description: "Create a named persistent child. Optional forkId inherits a historical Agent/session's context under a new identity, including across sessions. An optional compatible profile supplies model, thinking and system prompt; name is always required. Model and thinking are optional: explicit values override profile values, otherwise inherit the caller's configuration at creation; an inherited thinking level applies only when the resolved model matches the caller's, otherwise the child starts at Pi's default for its model. Omit message to start idle. When the initial message hands over work, set expectsReply: its watchdog is the only signal that reaches you if the child silently stalls (hung tool, forgotten reply, lost process). replyWithinMs is the reply timeout (1min–24h, default 20min); size it to the expected duration — alerts renew and never stop the child. For multi-stage work the child sends interim reports and decision requests without replyToMessageId and the correlated reply only when the whole task ends. Omit it for an idle child or a pure notification. If your tool schema forces a value for an optional field, pass null, \"\", or a blank string to mean omitted — never fabricate an ID.",
    parameters: AgentCreateParameters, prepareArguments: prepareAgentArgs("agent_create"),
    execute: async (_id, params, signal) => {
      const cleaned = dropReplyWithinMsWithoutExpectsReply(normalizeAgentArgs("agent_create", params as Record<string, unknown>));
      return request({ type: "child_create", requestId: randomUUID(), parentAgentId: agentId, message: cleaned.message as string | undefined, ...(cleaned.expectsReply === undefined ? {} : { expectsReply: cleaned.expectsReply as boolean }), ...(cleaned.replyWithinMs === undefined ? {} : { replyWithinMs: cleaned.replyWithinMs as number }), config: { name: cleaned.name as string, cwd: cleaned.cwd as string | undefined, profile: cleaned.profile as string | undefined, ...(cleaned.forkId === undefined ? {} : { forkId: cleaned.forkId as string }), model: cleaned.model ? parseModel(cleaned.model as string) : undefined, thinkingLevel: cleaned.thinking as string | undefined } }, signal);
    } });
  pi.registerTool({ ...agentToolRenderers("agent_profiles", identity), name: "agent_profiles", label: "List Agent Profiles", description: "List optional subagent profiles discovered from Pi's .pi/agents and .agents/agents directories; pass name to read one profile's current on-disk definition including its prompt; agent_status detail exposes an agent's frozen creation-time snapshot. Profiles are optional.", parameters: AgentProfilesParameters,
    prepareArguments: prepareAgentArgs("agent_profiles"),
    execute: async (_id, params, signal) => request({ type: "child_action", requestId: randomUUID(), action: "profiles", ...normalizeAgentArgs("agent_profiles", params as Record<string, unknown>) }, signal) });
  pi.registerTool({ ...agentToolRenderers("agent_models", identity), name: "agent_models", label: "List Models", description: "List models for agent_create/agent_config. Default searches only your configured scope (enabledModels/--models); all searches every usable model with scoped picks flagged and ranked first; hidden reports how many usable matches the scope hid. query word-matches ref+name (\"sonnet 5.5\", \"swe 2\"); provider filters one provider; type switches catalog kind; detail widens each entry with full capability fields. `current` marks your session's model. A model value is `provider/id` — copy the ref verbatim.", parameters: AgentModelsParameters,
    prepareArguments: prepareAgentArgs("agent_models"),
    execute: async (_id, params, signal, _update, ctx) => {
      const cleaned = normalizeAgentArgs("agent_models", params as Record<string, unknown>);
      return request({ type: "child_action", requestId: randomUUID(), action: "models", ...(cleaned.provider === undefined ? {} : { provider: cleaned.provider as string }), ...(cleaned.query === undefined ? {} : { query: cleaned.query as string }), ...(cleaned.all === undefined ? {} : { all: cleaned.all as boolean }), ...(cleaned.detail === undefined ? {} : { detail: cleaned.detail as boolean }), ...(ctx.model ? { currentRef: `${ctx.model.provider}/${ctx.model.id}` } : {}), ...(cleaned.type === undefined ? {} : { modelType: cleaned.type as string }) }, signal);
    } });
  pi.registerTool({ ...agentToolRenderers("agent_config", identity), name: "agent_config", label: "Configure Agent", description: "Change the model and/or thinking level of a strict descendant. Open agents are updated immediately; stopped agents use the new configuration on their next wake. This never starts a model turn.", parameters: AgentConfigParameters,
    prepareArguments: prepareAgentArgs("agent_config"),
    execute: async (_id, params, signal) => {
      const cleaned = normalizeAgentArgs("agent_config", params as Record<string, unknown>);
      const model = cleaned.model as string | undefined, thinking = cleaned.thinking as string | undefined;
      if (!model && thinking === undefined) throw new Error("CONFIG_EMPTY: model or thinking is required");
      return request({ type: "child_action", requestId: randomUUID(), action: "config", agentId: params.agentId, ...(model ? { model: parseModel(model) } : {}), ...(thinking === undefined ? {} : { thinkingLevel: thinking }) }, signal);
    } });
  pi.registerTool({ ...agentToolRenderers("agent_read", identity), name: "agent_read", label: "Read Agent", description: "Immediately read native history and message delivery updates for self or a descendant, never an ancestor's private dialog. Ordering (newest first by default, oldest for chronological) and paging are independent; page 1 shows the latest activity. types filters by entry type.", parameters: AgentReadParameters,
    prepareArguments: prepareAgentArgs("agent_read"),
    execute: async (_id, params, signal) => request({ type: "child_action", requestId: randomUUID(), action: "read", ...normalizeAgentArgs("agent_read", params as Record<string, unknown>) }, signal) });
  for (const action of ["status", "interrupt", "close", "resume"] as const) {
    const descriptions = { status: "Observe execution, not work success. For self or a descendant, also reports pendingInbound, the messages addressed to it that it has not read yet. A parent target returns compact metadata only. The frozen profile prompt is omitted unless detail is true.", interrupt: "Pause a descendant's current turn; keep its session, children and queued input.", close: "Close a descendant subtree, retaining all history; cancel the caller's completion waits for already-read messages in it.", resume: "Explicitly reopen a closed descendant without a model turn. Reopen closed ancestors first." };
    pi.registerTool({ ...agentToolRenderers(`agent_${action}`, identity), name: `agent_${action}`, label: `Agent ${action}`, description: descriptions[action], parameters: action === "status" ? AgentStatusParameters : AgentIdParameters,
      prepareArguments: prepareAgentArgs(`agent_${action}`),
      execute: async (_id, params, signal) => request({ type: "child_action", requestId: randomUUID(), action, ...normalizeAgentArgs(`agent_${action}`, params as Record<string, unknown>) }, signal) });
  }
  pi.registerTool({ ...agentToolRenderers("agent_list", identity), name: "agent_list", label: "List Agents", description: "List self, immediate parent, and direct children; recursive includes descendants. Agents are ordered by creation time, newest first by default (order: oldest flips it); page pages that sequence. states selects lifecycle states, excludeStates drops them; both filter before paging.", parameters: AgentListParameters,
    prepareArguments: prepareAgentArgs("agent_list"),
    execute: async (_id, params, signal) => request({ type: "child_action", requestId: randomUUID(), action: "list", ...normalizeAgentArgs("agent_list", params as Record<string, unknown>) }, signal) });

  pi.on("session_shutdown", (event) => {
    shuttingDown = true;
    box?.dispose();
    box = undefined;
    watchdog?.stop();
    // A self-reload keeps frames still queued for the parent (it may be reloading too): the next
    // generation sends them first. Taken before close, which would drop them.
    if (event?.reason === "reload") depositOutboundHandoff(agentId, bridge?.takeOutbound() ?? []);
    bridge?.close();
  });
}
