import { randomUUID } from "node:crypto";
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { decodeAgentRecord } from "../core/state.ts";
import type { NativeEntry } from "../core/types.ts";
import { isStateEnvelope, STATE_CUSTOM_TYPE } from "./state-store.ts";

const HEADER_SCAN_BYTES = 64 * 1024;
export const MAX_REGISTRY_LINE_BYTES = 1024 * 1024;
const MAX_ANCESTOR_DEPTH = 8;

/** Explicit marker written to fresh subagent child sessions so direct opens do not collide with ordinary Pi forks. */
export const CHILD_MARKER_CUSTOM_TYPE = "pi-subagent.child.v1";
/** Fork identity is appended after inherited history, never substituted into old messages. */
export const AGENT_FORK_MESSAGE_TYPE = "pi-subagent-fork";

export function childSystemPromptFile(childSessionFile: string): string { return `${childSessionFile}.system.md`; }

export function childMarkerEntry(agentId: string, timestamp = new Date().toISOString()): NativeEntry {
  return {
    type: "custom",
    customType: CHILD_MARKER_CUSTOM_TYPE,
    data: { version: 1, kind: "pi-subagent-child", agentId },
    id: randomUUID(),
    parentId: null,
    timestamp,
  };
}

/** Read only the first line, bounded, so a large transcript never blocks header validation. */
function readFirstLine(path: string): string | undefined {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(HEADER_SCAN_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes <= 0) return undefined;
    const text = buffer.subarray(0, bytes).toString("utf8");
    const newline = text.indexOf("\n");
    return newline === -1 ? text : text.slice(0, newline);
  } finally { closeSync(fd); }
}

function hasSessionHeader(line: string | undefined): boolean {
  if (!line) return false;
  try {
    const value = JSON.parse(line) as { type?: unknown; id?: unknown } | null;
    return !!value && value.type === "session" && typeof value.id === "string" && value.id.length > 0;
  } catch { return false; }
}

/**
 * Child sessions are Pi-native sessions: Pi mints the id and file name, and the
 * header carries the parent link the session picker renders as a tree. `SessionManager`
 * only builds this header in memory, so the caller must materialize it.
 */
function buildSession(cwd: string, sessionDir: string, parentSession: string | undefined, id?: string) {
  const session = SessionManager.create(cwd, sessionDir, {
    ...(id ? { id } : {}),
    ...(parentSession ? { parentSession } : {}),
  });
  const header = session.getHeader();
  const sessionFile = session.getSessionFile();
  if (!header || !sessionFile) throw new Error("PI_SUBAGENT_CHILD_SESSION_UNAVAILABLE: Pi did not produce a session header and file");
  return { sessionId: session.getSessionId(), sessionFile, header };
}

export interface ChildSessionFile { sessionId: string; sessionFile: string; }

/** Allocate a child session file and write its Pi-native header (and child marker by default). Never overwrites an existing file. */
export function createChildSessionFile(input: { cwd: string; sessionDir: string; parentSession?: string; markChild?: boolean }): ChildSessionFile {
  const { sessionId, sessionFile, header } = buildSession(input.cwd, input.sessionDir, input.parentSession);
  mkdirSync(dirname(sessionFile), { recursive: true });
  const lines = [JSON.stringify(header)];
  if (input.markChild !== false) lines.push(JSON.stringify(childMarkerEntry(sessionId, header.timestamp)));
  writeFileSync(sessionFile, `${lines.join("\n")}\n`, { flag: "wx" });
  return { sessionId, sessionFile };
}

/**
 * Startup contract for a child session. The recorded path is authoritative: a session file
 * written by an earlier version carries the Pi session id Pi generated at spawn, which need
 * not match the agent id, so an id mismatch alone is not corruption. Only a file with no
 * usable header is refused, because a file recreated by a bare append after deletion would
 * otherwise resume silently without the session identity it was created with.
 */
export function ensureChildSessionFile(input: { sessionFile: string; sessionId: string; cwd: string; parentSession?: string }): void {
  if (!existsSync(input.sessionFile)) {
    mkdirSync(dirname(input.sessionFile), { recursive: true });
    const { header } = buildSession(input.cwd, dirname(input.sessionFile), input.parentSession, input.sessionId);
    const lines = [JSON.stringify(header), JSON.stringify(childMarkerEntry(input.sessionId, header.timestamp))];
    writeFileSync(input.sessionFile, `${lines.join("\n")}\n`, { flag: "wx" });
    return;
  }
  if (!hasSessionHeader(readFirstLine(input.sessionFile))) throw new Error(`PI_SUBAGENT_CHILD_SESSION_INVALID: ${input.sessionFile} has no session header`);
}

/** True when the session's own entries carry a subagent child identity bound to this exact session ID. */
export function hasOwnChildMarker(entries: readonly NativeEntry[], sessionId: string): boolean {
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === CHILD_MARKER_CUSTOM_TYPE) {
      const data = entry.data as { version?: unknown; kind?: unknown; agentId?: unknown } | undefined;
      if (data?.version === 1 && data.kind === "pi-subagent-child" && data.agentId === sessionId) return true;
    }
    if (entry.type === "custom_message" && entry.customType === AGENT_FORK_MESSAGE_TYPE) {
      const details = entry.details as { agentId?: unknown } | undefined;
      if (details?.agentId === sessionId) return true;
    }
  }
  return false;
}

/** True when the session has already authored its own root registry entries (a child never does). */
function hasOwnRootRegistry(entries: readonly NativeEntry[], sessionId: string): boolean {
  for (const entry of entries) {
    if (entry.customType !== STATE_CUSTOM_TYPE) continue;
    if (isStateEnvelope(entry.data, sessionId)) return true;
  }
  return false;
}

/** Streams session lines with a 1 MiB cap so large transcripts are never allocated whole. */
export async function* readBoundedSessionLines(filePath: string): AsyncGenerator<string> {
  const stream = createReadStream(filePath);
  let chunks: Buffer[] = [];
  let length = 0;
  let skippingLongLine = false;
  try {
    for await (const chunk of stream) {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(start, end);
        if (!skippingLongLine) {
          if (length + part.length > MAX_REGISTRY_LINE_BYTES) { chunks = []; length = 0; skippingLongLine = true; }
          else { chunks.push(part); length += part.length; }
        }
        if (newline === -1) { start = chunk.length; continue; }
        if (!skippingLongLine) yield Buffer.concat(chunks, length).toString("utf8");
        chunks = []; length = 0; skippingLongLine = false;
        start = newline + 1;
      }
    }
    if (!skippingLongLine && length) yield Buffer.concat(chunks, length).toString("utf8");
  } finally { stream.destroy(); }
}

async function isRegisteredChildInAncestors(
  startParent: string,
  sessionId: string,
  sessionFile: string | undefined,
  onAncestorReadError?: (path: string, error: unknown) => void,
): Promise<boolean> {
  const pathCache = new Map<string, string>();
  const canonicalPath = async (filePath: string): Promise<string> => {
    const cached = pathCache.get(filePath);
    if (cached !== undefined) return cached;
    const resolved = resolve(filePath);
    let canonical: string;
    try { canonical = await realpath(resolved); }
    catch {
      try { canonical = join(await realpath(dirname(resolved)), basename(resolved)); }
      catch { canonical = resolved; }
    }
    pathCache.set(filePath, canonical);
    return canonical;
  };
  const canonicalSessionFile = sessionFile ? await canonicalPath(sessionFile) : undefined;
  const visited = new Set<string>();
  let current: string | undefined = startParent;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && current; depth++) {
    const canonical = await canonicalPath(current);
    if (visited.has(canonical)) break;
    visited.add(canonical);
    let nextParent: string | undefined;
    let sawHeader = false;
    try {
      for await (const line of readBoundedSessionLines(current)) {
        if (!sawHeader) {
          sawHeader = true;
          try {
            const header = JSON.parse(line) as { type?: unknown; parentSession?: unknown } | null;
            if (!header || header.type !== "session") break;
            if (typeof header.parentSession === "string" && header.parentSession.length > 0) nextParent = header.parentSession;
          } catch { break; }
          continue;
        }
        if (!line.includes(STATE_CUSTOM_TYPE)) continue;
        let entry: NativeEntry;
        try { entry = JSON.parse(line) as NativeEntry; } catch { continue; }
        if (!entry || entry.customType !== STATE_CUSTOM_TYPE) continue;
        const root = (entry.data as { rootSessionId?: string } | undefined)?.rootSessionId;
        if (!root || !isStateEnvelope(entry.data, root) || entry.data.recordType !== "agent") continue;
        const agent = decodeAgentRecord(entry.data.data, entry.data.version);
        if (!agent || agent.parentAgentId === null) continue;
        if (agent.agentId === sessionId) return true;
        if (canonicalSessionFile && await canonicalPath(agent.childSessionFile) === canonicalSessionFile) return true;
      }
    } catch (error) {
      // Fail open on unreadable/deleted ancestors so ordinary forks whose source was removed
      // remain usable; report non-ENOENT errors to the caller when requested.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") onAncestorReadError?.(current, error);
      break;
    }
    current = nextParent;
  }
  return false;
}

/**
 * Identify a subagent child session opened directly (`pi -c` / `/resume`) without blocking
 * ordinary Pi forks or worktree handoffs that also carry `header.parentSession`.
 */
export async function isSubagentChildSession(input: {
  sessionId: string;
  entries: readonly NativeEntry[];
  parentSession?: unknown;
  getSessionFile?: () => string | undefined;
  onAncestorReadError?: (path: string, error: unknown) => void;
}): Promise<boolean> {
  if (hasOwnChildMarker(input.entries, input.sessionId)) return true;
  let sessionFile: string | undefined;
  try { sessionFile = input.getSessionFile?.(); } catch { sessionFile = undefined; }
  // Legacy children created before native parentSession links still carry a sibling .system.md file.
  if (sessionFile && existsSync(childSystemPromptFile(sessionFile))) return true;
  const parentSession = typeof input.parentSession === "string" && input.parentSession.length > 0 ? input.parentSession : undefined;
  if (!parentSession) return false;
  if (hasOwnRootRegistry(input.entries, input.sessionId)) return false;
  return isRegisteredChildInAncestors(parentSession, input.sessionId, sessionFile, input.onAncestorReadError);
}
