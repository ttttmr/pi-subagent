import { AGENT_MESSAGE_BATCH_TYPE, agentBatchMembers } from "../core/message-batch.ts";
import { readFileSync } from "node:fs";
import { StateError, agentQueryLimit, decodeAgentRecord, decodeMessageRecord, type StateCore } from "../core/state.ts";
import { isStateEnvelope, STATE_CUSTOM_TYPE } from "./state-store.ts";
import type { AgentReadType, NativeEntry } from "../core/types.ts";

type HistoryItem = { type: AgentReadType; entryId: string; timestamp?: string; [key: string]: unknown };
const visibleText = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content) ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : "";
function bounded(value: unknown, depth = 0, budget = { nodes: 512, characters: 32_768 }): unknown {
  if (--budget.nodes < 0 || budget.characters <= 0) return "[truncated]";
  if (typeof value === "string") {
    const text = value.slice(0, Math.min(16_384, budget.characters));
    budget.characters -= text.length;
    return text;
  }
  if (value && typeof value === "object" && depth >= 8) return "[truncated]";
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const item of value.slice(0, 100)) {
      if (budget.nodes <= 0 || budget.characters <= 0) break;
      result.push(bounded(item, depth + 1, budget));
    }
    return result;
  }
  if (value && typeof value === "object") {
    const result: [string, unknown][] = [];
    for (const [key, data] of Object.entries(value).slice(0, 100)) {
      if (budget.nodes <= 0 || budget.characters <= 0) break;
      const label = key.slice(0, Math.min(256, budget.characters));
      budget.characters -= label.length;
      result.push([label, /^(authorization|cookie|password|secret|token|api[_-]?key|access[_-]?token)$/i.test(key) ? "[redacted]" : bounded(data, depth + 1, budget)]);
    }
    return Object.fromEntries(result);
  }
  return value;
}
function nativeEntries(path: string): NativeEntry[] {
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const lines = text.split("\n");
  // A process may currently be appending the last line. Never repair or rewrite it.
  lines.pop();
  return lines.filter(Boolean).map((line) => {
    try { return JSON.parse(line) as NativeEntry; } catch { throw new StateError("HISTORY_INVALID", path); }
  }).filter((entry) => entry.type !== "session");
}
function project(entry: NativeEntry, index: number, agentId: string, registry: boolean, includeToolDetails = false): HistoryItem[] {
  // Native custom entries and message-shaped fixtures share the same projection.
  if (entry.type === "custom_message") return project({ ...entry, type: "message", message: { ...entry, role: "custom" } }, index, agentId, registry, includeToolDetails);
  const base = { entryId: entry.id ?? String(index), timestamp: entry.timestamp };
  if (entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE) {
    if (!registry || !isStateEnvelope(entry.data, (entry.data as { rootSessionId?: string } | undefined)?.rootSessionId ?? "")) return [];
    const envelope = entry.data;
    if (envelope.recordType === "message") {
      const message = decodeMessageRecord(envelope.data, envelope.version);
      return message && (message.fromAgentId === agentId || message.toAgentId === agentId) ? [{ ...base, type: "agent_message", ...message, sequence: envelope.sequence }] : [];
    }
    if (envelope.recordType === "agent") {
      const agent = decodeAgentRecord(envelope.data, envelope.version);
      return agent?.agentId === agentId ? [{ ...base, type: "event", event: "agent_observation", name: agent.name, state: agent.state, activity: agent.activity, stopReason: agent.stopReason, sequence: envelope.sequence }] : [];
    }
    return [];
  }
  const message = entry.message as Record<string, unknown> | undefined;
  if (entry.type === "message" && message) {
    if (message.role === "custom") {
      // Agent messages are covered by authoritative registry items; other injected
      // customs (delivery receipts, turn errors, runtime faults, watchdog alerts)
      // only exist in the session, so they surface here as events.
      if (message.customType === "pi-subagent-message") return [];
      if (message.customType === AGENT_MESSAGE_BATCH_TYPE) return agentBatchMembers(message).flatMap((member, memberIndex) => project({ ...entry, id: `${base.entryId}:batch:${memberIndex}`, message: { ...member, role: "custom" } }, index, agentId, registry, includeToolDetails));
      // details go through the same bounding/redaction as every other item downstream.
      return [{ ...base, type: "event", event: String(message.customType ?? "custom"), text: visibleText(message.content), ...(message.details === undefined ? {} : { details: message.details }) }];
    }
    if (message.role === "user") return [{ ...base, type: "user", text: visibleText(message.content) }];
    if (message.role === "assistant") {
      const items: HistoryItem[] = [];
      const text = visibleText(message.content);
      if (text) items.push({ ...base, type: "assistant", text });
      if (Array.isArray(message.content)) for (const part of message.content) if (part.type === "toolCall") items.push({ ...base, type: "tool_call", toolCallId: part.id, name: part.name, arguments: bounded(part.arguments) });
      if (message.stopReason === "error" || message.stopReason === "aborted") items.push({ ...base, type: "event", event: message.stopReason, error: message.errorMessage });
      return items;
    }
    if (message.role === "toolResult") return [{ ...base, type: "tool_result", toolCallId: message.toolCallId, name: message.toolName, isError: message.isError, text: visibleText(message.content), ...(includeToolDetails && message.details !== undefined ? { details: message.details } : {}) }];
    return [];
  }
  if (["compaction", "branch_summary", "session_info", "model_change", "thinking_level_change"].includes(entry.type)) return [{ ...base, type: "event", event: entry.type }];
  return [];
}

/**
 * Two append-only streams — the root registry (coordination messages and
 * lifecycle observations) and the Agent's own session file — merged by
 * timestamp into one timeline. Ordering is independent of paging: `order`
 * sorts the merged timeline ("newest" first by default, so page 1 shows the
 * latest activity), and pages are consecutive windows over that sequence.
 * Every read is a fresh snapshot: newly appended entries shift into page 1,
 * and delivery-status updates are appended envelopes, so they show up on
 * the next page-1 read.
 */
export function readAgentHistory(state: StateCore, callerId: string, agentId: string, options: { types?: AgentReadType[]; limit?: number; page?: number; order?: "newest" | "oldest"; includeToolDetails?: boolean } = {}) {
  const agent = state.getAgent(agentId);
  if (!agent) throw new StateError("AGENT_NOT_FOUND", agentId);
  if (callerId !== agentId && !state.isAncestor(callerId, agentId)) throw new StateError("HISTORY_FORBIDDEN", "cannot read ancestor or unrelated private dialog");
  if (options.page !== undefined && (!Number.isInteger(options.page) || options.page < 1)) throw new StateError("QUERY_PAGE_INVALID", "page must be a positive integer");
  if (options.order !== undefined && options.order !== "newest" && options.order !== "oldest") throw new StateError("QUERY_ORDER_INVALID", "order must be newest or oldest");
  const wanted = new Set(options.types);
  const isRoot = agent.parentAgentId === null;
  const streams = { root: state.nativeEntries(), native: isRoot ? [] : nativeEntries(agent.childSessionFile) };
  const streamItems = (source: "root" | "native"): HistoryItem[] => {
    const matched: HistoryItem[] = [];
    const entries = streams[source];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const isRegistry = entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE;
      const items = source === "root" && !isRoot && !isRegistry ? [] : project(entry, index, agentId, source === "root", options.includeToolDetails);
      for (const item of items) if (!wanted.size || wanted.has(item.type)) matched.push(bounded(item) as HistoryItem);
    }
    return matched;
  };
  // Ascending two-pointer merge; a timestamp tie takes root first, matching registry-before-native ordering.
  const rootItems = streamItems("root"), nativeItems = streamItems("native");
  const merged: HistoryItem[] = [];
  let i = 0, j = 0;
  while (i < rootItems.length || j < nativeItems.length) {
    const takeRoot = !nativeItems[j] || (rootItems[i] && (rootItems[i]!.timestamp ?? "") <= (nativeItems[j]!.timestamp ?? ""));
    merged.push((takeRoot ? rootItems[i++] : nativeItems[j++])!);
  }
  // Newest-first (default) reads the timeline backward; oldest reads it chronologically.
  const sequence = options.order === "oldest" ? merged : merged.slice().reverse();
  const limit = agentQueryLimit(options);
  const page = options.page ?? 1;
  const start = (page - 1) * limit;
  return { agentId, name: agent.name, items: sequence.slice(start, start + limit), hasMore: start + limit < sequence.length };
}
