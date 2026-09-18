import { readFileSync } from "node:fs";
import { StateError, agentQueryLimit, decodeAgentRecord, decodeMessageRecord, type StateCore } from "../core/state.ts";
import { isStateEnvelope, STATE_CUSTOM_TYPE } from "./state-store.ts";
import type { AgentReadType, NativeEntry } from "../core/types.ts";

type HistoryItem = { type: AgentReadType; entryId: string; timestamp?: string; [key: string]: unknown };
type Position = { entry: number; part: number };
type Cursor = { version: 1; agentId: string; types: string; root: Position; native: Position };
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
function project(entry: NativeEntry, index: number, agentId: string, registry: boolean): HistoryItem[] {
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
    if (message.role === "custom") return []; // Agent messages come from authoritative registry updates.
    if (message.role === "user") return [{ ...base, type: "user", text: visibleText(message.content) }];
    if (message.role === "assistant") {
      const items: HistoryItem[] = [];
      const text = visibleText(message.content);
      if (text) items.push({ ...base, type: "assistant", text });
      if (Array.isArray(message.content)) for (const part of message.content) if (part.type === "toolCall") items.push({ ...base, type: "tool_call", toolCallId: part.id, name: part.name, arguments: bounded(part.arguments) });
      if (message.stopReason === "error" || message.stopReason === "aborted") items.push({ ...base, type: "event", event: message.stopReason, error: message.errorMessage });
      return items;
    }
    if (message.role === "toolResult") return [{ ...base, type: "tool_result", toolCallId: message.toolCallId, name: message.toolName, isError: message.isError, text: visibleText(message.content) }];
    return [];
  }
  if (["compaction", "branch_summary", "session_info", "model_change", "thinking_level_change"].includes(entry.type)) return [{ ...base, type: "event", event: entry.type }];
  return [];
}

/** Two append-only native streams; vector cursors preserve late delivery updates. */
export function readAgentHistory(state: StateCore, callerId: string, agentId: string, options: { types?: AgentReadType[]; cursor?: string; limit?: number; tail?: boolean } = {}) {
  const agent = state.getAgent(agentId);
  if (!agent) throw new StateError("AGENT_NOT_FOUND", agentId);
  if (callerId !== agentId && !state.isAncestor(callerId, agentId)) throw new StateError("HISTORY_FORBIDDEN", "cannot read ancestor or unrelated private dialog");
  if (options.tail && options.cursor) throw new StateError("CURSOR_INVALID", "tail reads start at the live end and cannot resume from a cursor");
  const types = [...new Set(options.types ?? [])].sort().join(",");
  let cursor: Cursor = { version: 1, agentId, types, root: { entry: 0, part: 0 }, native: { entry: 0, part: 0 } };
  if (options.cursor) {
    try {
      const parsed = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8")) as Cursor;
      if (parsed.version !== 1 || parsed.agentId !== agentId || parsed.types !== types || ![parsed.root, parsed.native].every((position) => position && Number.isSafeInteger(position.entry) && position.entry >= 0 && Number.isSafeInteger(position.part) && position.part >= 0)) throw new Error();
      cursor = parsed;
    } catch { throw new StateError("CURSOR_INVALID", "cursor must match agent and type filter"); }
  }
  const isRoot = agent.parentAgentId === null;
  const streams = { root: state.nativeEntries(), native: isRoot ? [] : nativeEntries(agent.childSessionFile) };
  const wanted = new Set(options.types);
  function peek(source: "root" | "native"): HistoryItem | undefined {
    const position = cursor[source];
    const entries = streams[source];
    if (position.entry > entries.length) throw new StateError("CURSOR_INVALID", "native history shortened");
    while (position.entry < entries.length) {
      const entry = entries[position.entry]!;
      const isRegistry = entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE;
      const items = source === "root" && !isRoot && !isRegistry ? [] : project(entry, position.entry, agentId, source === "root");
      while (position.part < items.length) {
        const item = items[position.part]!;
        if (!wanted.size || wanted.has(item.type)) return item;
        position.part++;
      }
      position.entry++; position.part = 0;
    }
    return undefined;
  }
  const limit = agentQueryLimit(options);
  if (options.tail) return readTail(agentId, agent.name, isRoot, streams, wanted, limit);
  const items: HistoryItem[] = [];
  while (items.length < limit) {
    const root = peek("root"), native = peek("native");
    if (!root && !native) break;
    const source = !native || (root && (root.timestamp ?? "") <= (native.timestamp ?? "")) ? "root" : "native";
    items.push(bounded(source === "root" ? root : native) as HistoryItem); cursor[source].part++;
  }
  const hasMore = Boolean(peek("root") || peek("native"));
  return { agentId, name: agent.name, items, nextCursor: Buffer.from(JSON.stringify(cursor)).toString("base64url"), hasMore };
}

/** Tail reads walk both streams backward so error triage can see the newest items
 * without paging from position zero; the returned cursor resumes forward watching. */
function readTail(agentId: string, name: string, isRoot: boolean, streams: { root: readonly NativeEntry[]; native: readonly NativeEntry[] }, wanted: Set<AgentReadType>, limit: number) {
  type Candidate = { item: HistoryItem; source: "root" | "native"; entry: number; part: number };
  // Newest-first candidates per stream; the global newest `limit` items of the
  // merged filtered timeline can only come from these windows.
  const collect = (source: "root" | "native"): Candidate[] => {
    const entries = streams[source];
    const found: Candidate[] = [];
    for (let index = entries.length - 1; index >= 0 && found.length < limit; index--) {
      const entry = entries[index]!;
      const isRegistry = entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE;
      const items = source === "root" && !isRoot && !isRegistry ? [] : project(entry, index, agentId, source === "root");
      for (let part = items.length - 1; part >= 0 && found.length < limit; part--) {
        const item = items[part]!;
        if (wanted.size && !wanted.has(item.type)) continue;
        found.push({ item: bounded(item) as HistoryItem, source, entry: index, part });
      }
    }
    return found; // newest → oldest within the stream
  };
  const rootWindow = collect("root"), nativeWindow = collect("native");
  // Descending two-pointer merge; a timestamp tie takes native first so the
  // reversed output matches the forward merge, where root wins ties.
  const selected: Candidate[] = [];
  let i = 0, j = 0;
  while (selected.length < limit && (i < rootWindow.length || j < nativeWindow.length)) {
    const root = rootWindow[i], native = nativeWindow[j];
    let take: "root" | "native";
    if (!native) take = "root";
    else if (!root) take = "native";
    else {
      const ats = root.item.timestamp ?? "", bts = native.item.timestamp ?? "";
      take = ats !== bts ? (ats > bts ? "root" : "native") : "native";
    }
    selected.push(take === "root" ? rootWindow[i++]! : nativeWindow[j++]!);
  }
  selected.reverse();
  const cursor: Cursor = { version: 1, agentId, types: [...wanted].sort().join(","), root: { entry: 0, part: 0 }, native: { entry: 0, part: 0 } };
  for (const candidate of selected) if (cursor[candidate.source].entry <= candidate.entry) cursor[candidate.source] = { entry: candidate.entry, part: candidate.part + 1 };
  const peekFrom = (source: "root" | "native"): HistoryItem | undefined => {
    const position = cursor[source];
    const entries = streams[source];
    while (position.entry < entries.length) {
      const entry = entries[position.entry]!;
      const isRegistry = entry.type === "custom" && entry.customType === STATE_CUSTOM_TYPE;
      const items = source === "root" && !isRoot && !isRegistry ? [] : project(entry, position.entry, agentId, source === "root");
      while (position.part < items.length) {
        const item = items[position.part]!;
        if (!wanted.size || wanted.has(item.type)) return item;
        position.part++;
      }
      position.entry++; position.part = 0;
    }
    return undefined;
  };
  return { agentId, name, items: selected.map((candidate) => candidate.item), nextCursor: Buffer.from(JSON.stringify(cursor)).toString("base64url"), hasMore: Boolean(peekFrom("root") || peekFrom("native")) };
}
