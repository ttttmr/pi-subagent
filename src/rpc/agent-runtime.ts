import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeServer } from "../bridge/server.ts";
import { ABORT_TIMEOUT_MS, READ_CONFIRM_TIMEOUT_MS, RUNTIME_FAULT_CODE_MAX, RUNTIME_FAULT_MESSAGE_MAX, boundedText } from "../core/types.ts";
import { formatToolActivity } from "../core/tool-activity.ts";
import { RpcClient, type RpcCommand, type RpcEvent, type RpcResponse, type RpcSpawnOptions } from "./client.ts";
import { agentIdentityText, childSessionName } from "../tool-contract.ts";
import { ensureChildSessionFile } from "../native/child-session.ts";
import type { AgentActivity, AgentConfigureInput, AgentRecord, AgentRuntime, MessageRecord, OutcomeReceipt, RuntimeAbortResult, RuntimeExitDiagnostics, RuntimeFault, RuntimeFaultReceipt, RuntimeLifecycleEvent, RuntimeObservation, TurnErrorReceipt, WatchdogAlertReceipt } from "../core/types.ts";

export interface NativeProcessRuntimeOptions {
  piCommand: string;
  childExtensionPath: string;
  bridge: BridgeServer;
  parentPid: number;
  parentIdentity: string;
  /** Pi-native session file of the direct parent, recorded as the child header's `parentSession`. */
  parentSessionFile?: string;
  controlTimeoutMs?: number;
  /**
   * Interrupt waits for the child to become idle, which includes draining its queue, so a
   * queued turn can outlast the control timeout. Give abort its own, longer budget; a timeout
   * there means the pause is still settling, not that it was refused.
   */
  abortTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Read-receipt hook: fired only for reads that arrive after the send settled
   * as queued-unread; in-window confirmations resolve the send directly. */
  readConfirmTimeoutMs?: number;
  /** Test seam: replace the spawned RPC client; defaults to `RpcClient.spawn`. */
  spawnRpc?: (options: RpcSpawnOptions) => AgentRpc;
}

/** Minimal RPC surface the runtime uses; `RpcClient` satisfies it and tests inject a fake. */
export interface AgentRpc {
  readonly pid?: number;
  readonly exited: boolean;
  request(command: RpcCommand, timeoutMs?: number): Promise<RpcResponse>;
  onEvent(listener: (event: RpcEvent) => void): () => void;
  close(timeoutMs?: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/**
 * Children are driven by `sendMessage`, which does not fire `before_agent_start`,
 * so fixed runtime guidance is appended first, followed by the optional profile
 * prompt, at spawn instead of per turn.
 */
export function childSystemPromptAdditions(agent: Pick<AgentRecord, "agentId" | "parentAgentId" | "profile" | "fork">): string[] {
  return [
    // Fork identity is an appended custom message, never a replacement for the
    // source's historical system identity (including compaction checkpoints).
    agent.fork ? undefined : agentIdentityText(agent.agentId, agent.parentAgentId),
    "Before proceeding, read the bundled `agent-coordination` Skill and follow its guidance.",
    agent.profile?.name ? `Agent Profile: ${agent.profile.name}` : undefined,
    agent.profile?.prompt,
  ].filter((value): value is string => !!value);
}

export function childSystemPromptFile(childSessionFile: string): string { return `${childSessionFile}.system.md`; }

export function childRpcArgs(agent: Pick<AgentRecord, "childSessionFile" | "model" | "thinkingLevel">, options: { childExtensionPath: string; skillPath: string; systemPromptFile?: string }): string[] {
  const args = ["--mode", "rpc", "--session", agent.childSessionFile, "--extension", options.childExtensionPath, "--skill", options.skillPath];
  if (options.systemPromptFile) args.push("--append-system-prompt", options.systemPromptFile);
  if (agent.model) args.push("--model", `${agent.model.provider}/${agent.model.id}`);
  if (agent.thinkingLevel) args.push("--thinking", agent.thinkingLevel);
  return args;
}

/** Owns one RPC process. Delivery acknowledges context, never model/business success. */
/** Queue-ack outcome for one inbound_message: accepted, refused, disconnected, or timed out. */
interface InboundAck { accepted: boolean; disconnected?: boolean; timeout?: boolean; error?: string }

export class NativeProcessRuntime implements AgentRuntime {
  private rpc?: AgentRpc;
  private unsubscribeBridge?: () => void;
  private connectionId?: string;
  private expectedClose = false;
  private configuration?: Pick<AgentRecord, "model" | "thinkingLevel">;
  private readonly submitted = new Set<string>();
  /** In-window read confirmations resolve with the delivered frame's own observation,
   * so readAt records the child's true read time, not the parent's processing time. */
  private readonly waiting = new Map<string, (observation: RuntimeObservation | undefined) => void>();
  /** In-flight inbound sends waiting for the child's queue acknowledgement. */
  private readonly inboundWaiting = new Map<string, (ack: InboundAck) => void>();
  private readonly listeners = new Set<(event: RuntimeLifecycleEvent) => void>();
  private emittedUnexpectedExit = false;
  constructor(private readonly options: NativeProcessRuntimeOptions) {}
  onLifecycleEvent(listener: (event: RuntimeLifecycleEvent) => void): () => void {
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  async start(agent: AgentRecord): Promise<RuntimeObservation> {
    if (!this.rpc || this.rpc.exited) {
      // A fork is a fixed snapshot, not a recipe to reconstruct from a source
      // that may have changed. Never silently resume it as an empty session.
      if (agent.fork && !existsSync(agent.childSessionFile)) throw new Error(`PI_SUBAGENT_FORK_SESSION_MISSING: ${agent.childSessionFile}`);
      mkdirSync(dirname(agent.childSessionFile), { recursive: true });
      ensureChildSessionFile({ sessionFile: agent.childSessionFile, sessionId: agent.agentId, cwd: agent.cwd, ...(this.options.parentSessionFile ? { parentSession: this.options.parentSessionFile } : {}) });
      this.connectionId = randomUUID();
      const secret = this.options.bridge.authorizeAgentConnection(agent.agentId, this.connectionId);
      this.unsubscribeBridge?.();
      const unsubscribeMessages = this.options.bridge.onAgentMessage(agent.agentId, this.connectionId, (message) => {
        if (message.type === "inbound_result") {
          const waiter = this.inboundWaiting.get(message.messageId);
          if (waiter) { this.inboundWaiting.delete(message.messageId); waiter({ accepted: message.accepted, error: message.error }); }
          return;
        }
        if (message.type !== "delivered" || !this.submitted.delete(message.messageId)) return;
        // An in-flight send consumes the confirmation directly; a settled send
        // gets the delivered event plus an explicit read receipt.
        const waiter = this.waiting.get(message.messageId);
        if (waiter) { waiter(this.observation(agent, message.observedAt, message.sessionFile)); return; }
        this.emit({ type: "delivered", messageId: message.messageId, observation: this.observation(agent, message.observedAt, message.sessionFile) });
      });
      const unsubscribeDisconnect = this.options.bridge.onAgentDisconnect(agent.agentId, this.connectionId, () => {
        for (const resolve of this.inboundWaiting.values()) resolve({ accepted: false, disconnected: true });
        this.inboundWaiting.clear();
        for (const resolve of this.waiting.values()) resolve(undefined);
        this.waiting.clear();
        this.submitted.clear();
        if (!this.expectedClose) this.emitRuntimeFault(agent, { code: "PI_SUBAGENT_BRIDGE_DISCONNECTED", phase: "transport", message: "Agent bridge connection closed before the runtime confirmed shutdown", observedAt: new Date().toISOString() });
      });
      this.unsubscribeBridge = () => { unsubscribeMessages(); unsubscribeDisconnect(); };
      this.emittedUnexpectedExit = false;
      this.expectedClose = false;
      // Children run as full Pi sessions: user extensions (including custom
      // providers), skills, prompt templates, themes, and context files all
      // load with normal discovery and project-trust rules. The bridge-facing
      // child extension and the bundled coordination skill are forced on top.
      // Fresh-child identity and profile are appended at spawn because message-triggered
      // turns never fire `before_agent_start`. Forks already have their identity
      // transition in native history; bridge authentication still uses the new ID.
      const additions = childSystemPromptAdditions(agent);
      let systemPromptFile: string | undefined;
      if (additions.length) {
        systemPromptFile = childSystemPromptFile(agent.childSessionFile);
        writeFileSync(systemPromptFile, `${additions.join("\n\n")}\n`, "utf8");
      }
      const args = childRpcArgs(agent, { childExtensionPath: this.options.childExtensionPath, skillPath: fileURLToPath(new URL("../../skills/agent-coordination/SKILL.md", import.meta.url)), systemPromptFile });
      const spawnRpc = this.options.spawnRpc ?? ((options: RpcSpawnOptions) => RpcClient.spawn(options));
      let turnError: { error: string } | undefined;
      this.rpc = spawnRpc({ command: this.options.piCommand, args, cwd: agent.cwd, env: {
        ...process.env, ...this.options.env,
        PI_SUBAGENT_AGENT_ID: agent.agentId, PI_SUBAGENT_PARENT_AGENT_ID: agent.parentAgentId ?? "",
        PI_SUBAGENT_AGENT_NAME: agent.name,
        PI_SUBAGENT_PARENT_PID: String(this.options.parentPid), PI_SUBAGENT_PARENT_IDENTITY: this.options.parentIdentity,
        PI_SUBAGENT_BRIDGE_PATH: this.options.bridge.path, PI_SUBAGENT_BRIDGE_SECRET: secret,
        PI_SUBAGENT_CHILD_SESSION: agent.childSessionFile, PI_SUBAGENT_CONNECTION_ID: this.connectionId,
      }, timeoutMs: this.options.controlTimeoutMs ?? 30_000 });
      this.rpc.onEvent((event) => {
        if (event.type === "rpc_process_error" && !this.expectedClose) this.emitRuntimeFault(agent, { code: "PI_SUBAGENT_RPC_PROCESS_ERROR", phase: "process", message: String(event.error ?? "RPC process error"), observedAt: new Date().toISOString() });
        if (event.type === "rpc_parse_error" && !this.expectedClose) {
          // The decoder already drops the offending line; keep only bounded
          // diagnostics so a malformed giant frame is not retained in memory.
          const head = typeof event.lineHead === "string" && event.lineHead.length > 0 ? ` · line head: ${event.lineHead}` : "";
          const size = typeof event.lineObservedBytes === "number" ? ` · observed line bytes: ${event.lineObservedBytes}` : "";
          this.emitRuntimeFault(agent, { code: "PI_SUBAGENT_RPC_PARSE_ERROR", phase: "protocol", message: `${String(event.error ?? "RPC output could not be parsed")}${size}${head}`, observedAt: new Date().toISOString() });
        }
        if (event.type === "message_update") {
          const update = event.assistantMessageEvent as { type?: string; delta?: unknown } | undefined;
          if (update?.type === "text_delta" && typeof update.delta === "string") this.emit({ type: "public_text", delta: update.delta });
        }
        const activity: Record<string, AgentActivity> = { agent_start: "generating", tool_execution_start: "tool", tool_execution_end: "generating", auto_compaction_start: "compacting", auto_compaction_end: "generating", auto_retry_start: "retrying", auto_retry_end: "generating" };
        if (activity[event.type]) this.emit({ type: "activity", activity: activity[event.type]!, ...(event.type === "tool_execution_start" && typeof event.toolName === "string" ? { toolName: formatToolActivity(event.toolName, event.args) } : {}), observation: this.observation(agent) });
        // Pi forwards the settled run's messages on agent_end; the last assistant
        // carries stopReason/errorMessage. Buffer it so agent_settled can tell a
        // silent model/provider death apart from an ordinary idle return.
        if (event.type === "agent_end" && Array.isArray(event.messages)) {
          const messages = event.messages as Array<{ role?: string; stopReason?: string; errorMessage?: string }>;
          for (let index = messages.length - 1; index >= 0; index--) {
            const message = messages[index];
            if (message?.role !== "assistant") continue;
            turnError = message.stopReason === "error" ? { error: message.errorMessage ?? "model request failed without a reason" } : undefined;
            break;
          }
        }
        if (event.type === "agent_settled") {
          this.emit({ type: "settled", observation: this.observation(agent) });
          // Settled fires after auto-retries are exhausted, so a buffered error
          // is terminal for that turn; wake the parent instead of leaving it silent-idle.
          if (turnError) {
            this.emit({ type: "turn_error", error: turnError.error, observation: this.observation(agent) });
            turnError = undefined;
          }
        }
        if (event.type === "rpc_exit") {
          this.unsubscribeBridge?.();
          this.submitted.clear();
          for (const resolve of this.inboundWaiting.values()) resolve({ accepted: false, disconnected: true });
          this.inboundWaiting.clear();
          for (const resolve of this.waiting.values()) resolve(undefined);
          this.waiting.clear();
          const diagnostics: RuntimeExitDiagnostics = {
            code: typeof event.code === "number" ? event.code : null,
            signal: typeof event.signal === "string" ? event.signal as NodeJS.Signals : null,
          };
          this.emit({ type: "exit", reason: this.expectedClose ? "normal" : "unknown", diagnostics, observation: this.observation(agent) });
        }
      });
    }
    const observation = await this.readObservation(agent);
    this.configuration = { model: observation.model, thinkingLevel: observation.thinkingLevel };
    return observation;
  }
  async configure(agent: AgentRecord, input: AgentConfigureInput): Promise<RuntimeObservation> {
    if (!this.rpc || this.rpc.exited || !this.connectionId || !this.options.bridge.isAgentConnected(agent.agentId, this.connectionId)) {
      const error = new Error("PI_SUBAGENT_CHILD_DISCONNECTED: cannot configure a stopped child runtime");
      this.reportControlFault(agent, error);
      throw error;
    }
    let modelChanged = false;
    try {
      if (input.model) {
        const model = await this.rpc.request({ type: "set_model", provider: input.model.provider, modelId: input.model.id });
        if (!model.success) throw new Error(`PI_SUBAGENT_SET_MODEL_FAILED: ${boundedText(model.error, RUNTIME_FAULT_MESSAGE_MAX, "set_model rejected")}`);
        modelChanged = true;
      }
      if (input.thinkingLevel !== undefined) {
        const thinking = await this.rpc.request({ type: "set_thinking_level", level: input.thinkingLevel });
        if (!thinking.success) throw new Error(`PI_SUBAGENT_SET_THINKING_FAILED: ${boundedText(thinking.error, RUNTIME_FAULT_MESSAGE_MAX, "set_thinking_level rejected")}`);
      }
      const expected = { ...agent, ...(input.model ? { model: input.model } : {}) };
      const observation = await this.readObservation(expected, true);
      this.configuration = { model: observation.model, thinkingLevel: observation.thinkingLevel };
      return observation;
    } catch (error) {
      this.reportControlFault(agent, error);
      // A multi-field update can fail after the first RPC landed. Restore the
      // known previous values when possible; the original error remains primary.
      try {
        if (modelChanged && agent.model) await this.rpc.request({ type: "set_model", provider: agent.model.provider, modelId: agent.model.id });
        if (input.thinkingLevel !== undefined && agent.thinkingLevel !== undefined) await this.rpc.request({ type: "set_thinking_level", level: agent.thinkingLevel });
      } catch { /* best effort; caller receives the original configuration error */ }
      throw error;
    }
  }
  private async readObservation(agent: AgentRecord, reportFailure = false): Promise<RuntimeObservation> {
    try {
      if (!this.rpc) throw new Error("PI_SUBAGENT_CHILD_DISCONNECTED: runtime is not started");
      const response = await this.rpc.request({ type: "get_state" });
      if (!response.success) throw new Error(`PI_SUBAGENT_GET_STATE_FAILED: ${boundedText(response.error, RUNTIME_FAULT_MESSAGE_MAX, "get_state rejected")}`);
      if (!this.connectionId || !this.options.bridge.isAgentConnected(agent.agentId, this.connectionId)) throw new Error("PI_SUBAGENT_CHILD_DISCONNECTED: child extension did not authenticate");
      const data = response.data as { model?: { provider?: string; id?: string }; thinkingLevel?: string; sessionFile?: string; sessionName?: string } | undefined;
      const observation: RuntimeObservation = {
        pid: this.rpc.pid, connectionId: this.connectionId, sessionFile: data?.sessionFile ?? agent.childSessionFile,
        model: data?.model?.provider && data.model.id ? { provider: data.model.provider, id: data.model.id } : undefined,
        thinkingLevel: data?.thinkingLevel, observedAt: new Date().toISOString(),
      };
      if (agent.model && (observation.model?.provider !== agent.model.provider || observation.model.id !== agent.model.id)) throw new Error(`PI_SUBAGENT_MODEL_METADATA_MISMATCH: ${agent.agentId}`);
      if (data?.sessionName !== childSessionName(agent.name)) throw new Error(`PI_SUBAGENT_NAME_METADATA_MISMATCH: ${agent.agentId}`);
      return observation;
    } catch (error) {
      if (reportFailure) this.reportControlFault(agent, error);
      throw error;
    }
  }
  async send(agent: AgentRecord, message: MessageRecord): Promise<{ delivered: boolean; readConfirmed?: boolean; observation?: RuntimeObservation; error?: string }> {
    if (!this.rpc || this.rpc.exited || !this.connectionId || !this.options.bridge.isAgentConnected(agent.agentId, this.connectionId)) {
      const error = new Error("PI_SUBAGENT_CHILD_DISCONNECTED");
      this.reportControlFault(agent, error);
      return { delivered: false, error: error.message };
    }
    this.submitted.add(message.messageId);
    const confirmed = new Promise<RuntimeObservation | undefined>((resolve) => this.waiting.set(message.messageId, resolve));
    // The inbound ack confirms the child accepted the message into its inbound path;
    // the read confirmation still arrives later via the delivered event.
    const acked = new Promise<InboundAck>((resolve) => this.inboundWaiting.set(message.messageId, resolve));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const sent = this.options.bridge.sendToAgent(agent.agentId, { type: "inbound_message", messageId: message.messageId, fromAgentId: message.fromAgentId, toAgentId: message.toAgentId, text: message.text, delivery: message.delivery, createdAt: message.createdAt, expectsReply: message.expectsReply, ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}), ...(message.replyWithinMs === undefined ? {} : { replyWithinMs: message.replyWithinMs }) });
      if (!sent) { this.submitted.delete(message.messageId); const error = new Error("PI_SUBAGENT_CHILD_DISCONNECTED"); this.reportControlFault(agent, error); return { delivered: false, error: error.message }; }
      const ack = await Promise.race([acked, new Promise<InboundAck>((resolve) => { ackTimer = setTimeout(() => resolve({ accepted: false, timeout: true }), this.options.controlTimeoutMs ?? 30_000); })]);
      if (ack.disconnected) { this.submitted.delete(message.messageId); const error = new Error("PI_SUBAGENT_CHILD_DISCONNECTED"); this.reportControlFault(agent, error); return { delivered: false, error: error.message }; }
      if (!ack.accepted) {
        // A real rejection is a hard failure and forgets the submission. An ack timeout
        // proves nothing about the message, so keep tracking it: a late delivered frame
        // still upgrades the outcome, and rpc_exit reclaims the entry either way.
        if (ack.timeout) {
          const error = new Error("PI_SUBAGENT_INBOUND_ACK_TIMEOUT: no acknowledgement from child");
          this.reportControlFault(agent, error);
          return { delivered: false, error: error.message };
        }
        this.submitted.delete(message.messageId);
        return { delivered: false, error: `target rejected: ${ack.error ?? "message rejected"}` };
      }
      // Idle children ack within the short window and finish here; busy children
      // queue past it and confirm via the delivered event plus a read receipt.
      const read = await Promise.race([confirmed, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.options.readConfirmTimeoutMs ?? READ_CONFIRM_TIMEOUT_MS); })]);
      return read ? { delivered: true as const, observation: read } : { delivered: true as const, readConfirmed: false as const, observation: this.observation(agent) };
    } catch (error) {
      this.submitted.delete(message.messageId);
      const cause = error instanceof Error ? error : new Error(String(error));
      this.reportControlFault(agent, cause);
      return { delivered: false, error: cause.message };
    }
    finally { clearTimeout(timer); clearTimeout(ackTimer); this.waiting.delete(message.messageId); this.inboundWaiting.delete(message.messageId); }
  }
  async abort(_agent: AgentRecord): Promise<RuntimeAbortResult> {
    if (!this.rpc || this.rpc.exited) return { accepted: false, observedAt: new Date().toISOString(), error: "PI_SUBAGENT_ABORT_DISCONNECTED" };
    try {
      // Interrupt pauses the current turn only. Queued inbound messages stay in the
      // native queue and are not dropped — but native abort does not kick the queue,
      // so the child sits idle until the next message wakes it and drains it together.
      // clear_queue belongs to Esc-to-discard, which this control does not express.
      const abort = await this.rpc.request({ type: "abort" }, this.options.abortTimeoutMs ?? ABORT_TIMEOUT_MS);
      return { accepted: abort.success, observedAt: new Date().toISOString(), error: abort.success ? undefined : "PI_SUBAGENT_ABORT_REJECTED" };
    } catch (error) {
      this.reportControlFault(_agent, error);
      // Interrupt waits for the child to drain, so a timeout is not a refusal: the request went
      // out and the pause is most likely settling. Report it as accepted because claiming
      // failure would make callers retry a pause that already landed. The wording stays at what
      // is actually known — the request was sent, completion is unconfirmed — since a timeout
      // cannot distinguish "draining" from "the child stopped responding".
      const timeout = error instanceof Error && error.message.startsWith("RPC request timeout:");
      return timeout
        ? { accepted: true, observedAt: new Date().toISOString(), error: "PI_SUBAGENT_ABORT_PENDING: pause requested, completion unconfirmed; inspect with agent_status" }
        : { accepted: false, observedAt: new Date().toISOString(), error: String(error) };
    }
  }
  async close(agent: AgentRecord): Promise<{ exited: boolean; code?: number; signal?: string; observedAt: string }> {
    // A runtime that failed before authenticating still holds a bridge launch reservation
    // and listener subscriptions; release them even when no RPC process was ever assigned.
    this.cancelPendingConnection(agent);
    if (!this.rpc) {
      this.unsubscribeBridge?.();
      this.unsubscribeBridge = undefined;
      return { exited: true, observedAt: new Date().toISOString() };
    }
    this.expectedClose = true;
    // The graceful shutdown request travels over the data plane; a wedged child
    // still falls through to the stdin EOF fallback inside rpc.close.
    try { this.options.bridge.sendToAgent(agent.agentId, { type: "close_request" }); } catch { /* EOF fallback handles it */ }
    for (const resolve of this.inboundWaiting.values()) resolve({ accepted: false, disconnected: true });
    this.inboundWaiting.clear();
    try {
      const result = await this.rpc.close(this.options.controlTimeoutMs ?? 5_000);
      const exited = result.code !== null || result.signal !== null || this.rpc.exited;
      if (exited) this.unsubscribeBridge?.();
      else this.emitRuntimeFault(agent, { code: "PI_SUBAGENT_CLOSE_TIMEOUT", phase: "control", message: "Close requested but the RPC process did not confirm exit", observedAt: new Date().toISOString() });
      return { exited, code: result.code ?? undefined, signal: result.signal ?? undefined, observedAt: new Date().toISOString() };
    } catch (error) {
      this.reportControlFault(agent, error);
      return { exited: false, observedAt: new Date().toISOString() };
    }
  }
  /** Drop an unused launch reservation so a failed spawn does not leak bridge state. */
  private cancelPendingConnection(agent: AgentRecord): void {
    if (this.connectionId) this.options.bridge.cancelAgentConnection(agent.agentId, this.connectionId);
  }
  private observation(agent: AgentRecord, observedAt = new Date().toISOString(), sessionFile = agent.childSessionFile): RuntimeObservation {
    return { pid: this.rpc?.pid, connectionId: this.connectionId, sessionFile, model: this.configuration?.model ?? agent.model, thinkingLevel: this.configuration?.thinkingLevel ?? agent.thinkingLevel, observedAt };
  }
  private reportControlFault(agent: AgentRecord, error: unknown): void {
    if (this.expectedClose) return;
    const message = boundedText(error instanceof Error ? error.message : error, RUNTIME_FAULT_MESSAGE_MAX, "unknown runtime error");
    if (!/^(RPC request timeout|PI_SUBAGENT_(CHILD_DISCONNECTED|INBOUND_ACK_TIMEOUT|GET_STATE_FAILED|SET_MODEL_FAILED|SET_THINKING_FAILED|MODEL_METADATA_MISMATCH|NAME_METADATA_MISMATCH))/.test(message)) return;
    const timeout = message.startsWith("RPC request timeout:") || message.startsWith("PI_SUBAGENT_INBOUND_ACK_TIMEOUT");
    const separator = message.indexOf(":");
    const rawCode = timeout ? "PI_SUBAGENT_RPC_TIMEOUT" : (separator > 0 ? message.slice(0, separator) : "PI_SUBAGENT_CONTROL_FAILED");
    this.emitRuntimeFault(agent, { code: boundedText(rawCode, RUNTIME_FAULT_CODE_MAX, "PI_SUBAGENT_CONTROL_FAILED"), phase: timeout ? "control" : "transport", message, observedAt: new Date().toISOString() });
  }
  private emitRuntimeFault(agent: AgentRecord, fault: RuntimeFault): void {
    if (fault.code === "PI_SUBAGENT_UNEXPECTED_EXIT") {
      if (this.emittedUnexpectedExit) return;
      this.emittedUnexpectedExit = true;
    }
    this.emit({ type: "runtime_fault", fault: { ...fault, code: boundedText(fault.code, RUNTIME_FAULT_CODE_MAX, "PI_SUBAGENT_CONTROL_FAILED"), message: boundedText(fault.message, RUNTIME_FAULT_MESSAGE_MAX, "runtime fault") }, observation: this.observation(agent, fault.observedAt) });
  }
  private emit(event: RuntimeLifecycleEvent): void { for (const listener of this.listeners) listener(event); }
  deliverOutcomeReceipt(receipt: OutcomeReceipt): void {
    this.options.bridge.sendToAgent(receipt.toAgentId, { type: "delivery_receipt", ...receipt });
  }
  deliverTurnError(receipt: TurnErrorReceipt): void {
    this.options.bridge.sendToAgent(receipt.toAgentId, { type: "turn_error", ...receipt });
  }
  deliverRuntimeFault(receipt: RuntimeFaultReceipt): void {
    this.options.bridge.sendToAgent(receipt.toAgentId, { type: "runtime_fault", ...receipt });
  }
  deliverWatchdogAlert(receipt: WatchdogAlertReceipt): void {
    this.options.bridge.sendToAgent(receipt.toAgentId, { type: "watchdog_alert", ...receipt });
  }
}
