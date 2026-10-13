import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, open, readFile, readdir, realpath, rm } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildContextEntries, getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentForkSource, AgentRecord, NativeEntry } from "../core/types.ts";
import { decodeAgentRecord, StateError } from "../core/state.ts";
import { agentIdentityText } from "../tool-contract.ts";
import { createChildSessionFile, type ChildSessionFile } from "./child-session.ts";
import { isStateEnvelope, STATE_CUSTOM_TYPE } from "./state-store.ts";

/** Fork identity is appended after inherited history, never substituted into old messages. */
export const AGENT_FORK_MESSAGE_TYPE = "pi-subagent-fork";

async function sessionFiles(roots: readonly string[]): Promise<string[]> {
  const files = new Set<string>();
  const visited = new Set<string>();
  async function visit(path: string): Promise<void> {
    let canonical: string;
    try { canonical = await realpath(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (visited.has(canonical)) return;
    visited.add(canonical);
    for (const entry of await readdir(canonical, { withFileTypes: true })) {
      const child = join(canonical, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.add(child);
    }
  }
  for (const root of roots) await visit(root);
  return [...files];
}

/** Detects Pi's timestamped session filenames, which encode the native session ID. */
function isPiTimestampedSessionFilename(path: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl$/.test(basename(path));
}

async function sessionHeader(path: string): Promise<{ id: string; isRoot: boolean } | undefined> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const headerEnd = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (headerEnd === -1) return undefined;
    const firstLine = buffer.subarray(0, headerEnd).toString("utf8");
    try {
      const header = JSON.parse(firstLine);
      if (header?.type !== "session" || typeof header.id !== "string") return undefined;
      const parentSession = header.parentSession;
      const isRoot = parentSession === undefined || parentSession === null || parentSession === "";
      return { id: header.id, isRoot };
    } catch { return undefined; }
  } finally { await file.close(); }
}

const MAX_REGISTRY_LINE_BYTES = 1024 * 1024;

/** Streams registry lines with a 1 MiB cap so large root transcripts aren't allocated whole. */
async function* sessionLines(path: string): AsyncGenerator<string> {
  const stream = createReadStream(path);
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

function isPathWithin(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && (child === "" || (child !== ".." && !child.startsWith(`..${sep}`)));
}

/** Resolve a full historical ID across Pi sessions; registry paths support legacy Agent IDs. */
export async function resolveAgentForkSession(forkId: string, input: { sessionDir: string; agents?: readonly AgentRecord[]; sessionRoots?: readonly string[] }): Promise<string> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(forkId)) throw new StateError("FORK_ID_INVALID", `forkId must be a full Agent or Pi session ID, not a path or prefix; got ${JSON.stringify(forkId)}. To create a fresh child instead, omit forkId or pass a blank string.`);
  const candidates = new Set<string>();
  let missingPath: string | undefined;
  const addCandidate = async (path: string) => {
    try { candidates.add(await realpath(path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new StateError("FORK_SOURCE_MISSING", path);
      throw error;
    }
  };
  const roots = [input.sessionDir, ...(input.sessionRoots ?? [join(getAgentDir(), "sessions")])];
  const files = await sessionFiles(roots);
  const scannedFiles = new Set(files.map((file) => resolve(file)));
  const searchRoots = new Set<string>();
  for (const root of roots) {
    searchRoots.add(resolve(root));
    try { searchRoots.add(await realpath(root)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const isInSearchRoot = (path: string) => [...searchRoots].some((root) => isPathWithin(root, resolve(path)));
  const addRegistryCandidate = async (path: string) => {
    try {
      const canonical = await realpath(path);
      if (scannedFiles.has(canonical)) candidates.add(canonical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (isInSearchRoot(path)) missingPath ??= path;
    }
  };
  // Current in-memory tree records remain authoritative, including custom session stores.
  for (const agent of input.agents ?? []) if (agent.agentId === forkId) {
    try { await addCandidate(agent.childSessionFile); }
    catch (error) {
      if (!(error instanceof StateError) || error.code !== "FORK_SOURCE_MISSING") throw error;
      missingPath ??= agent.childSessionFile;
    }
  }

  // Pi-generated timestamped filenames encode the session ID after the final `_`;
  // verify those candidates first, falling back to headers if none match.
  const filenameCandidates = files.filter((file) => basename(file).endsWith(`_${forkId}.jsonl`));
  const inspected = new Set<string>();
  const registryFiles = new Set<string>();
  const inspectHeader = async (file: string): Promise<boolean> => {
    if (inspected.has(file)) return false;
    inspected.add(file);
    try {
      const header = await sessionHeader(file);
      if (!header) return false;
      if (header.isRoot) registryFiles.add(file);
      if (header.id !== forkId) return false;
      await addCandidate(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  };
  let foundNamedSession = false;
  for (const file of filenameCandidates) {
    const matches = await inspectHeader(file);
    if (matches && isPiTimestampedSessionFilename(file)) foundNamedSession = true;
  }
  for (const file of files) {
    if (inspected.has(file)) continue;
    if (!foundNamedSession || !isPiTimestampedSessionFilename(file)) await inspectHeader(file);
  }
  // Legacy root/agent IDs have no native filename mapping; find root registries even
  // when a native session candidate exists so cross-namespace collisions stay ambiguous.
  const mayBeLegacyAgentId = /^(?:agent|root)_/.test(forkId);
  if (mayBeLegacyAgentId) for (const file of files) if (!inspected.has(file)) await inspectHeader(file);
  if (mayBeLegacyAgentId || !candidates.size) for (const file of registryFiles) {
    const records = new Map<string, { sequence: number; agent: AgentRecord }>();
    try {
      for await (const line of sessionLines(file)) {
        if (!line.includes(forkId) || !line.includes(STATE_CUSTOM_TYPE)) continue;
        let entry: NativeEntry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!entry || entry.customType !== STATE_CUSTOM_TYPE) continue;
        const root = (entry.data as { rootSessionId?: string } | undefined)?.rootSessionId;
        if (!root || !isStateEnvelope(entry.data, root) || entry.data.recordType !== "agent") continue;
        const agent = decodeAgentRecord(entry.data.data, entry.data.version);
        if (agent?.agentId !== forkId) continue;
        if ((records.get(root)?.sequence ?? 0) < entry.data.sequence) records.set(root, { sequence: entry.data.sequence, agent });
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    for (const { agent } of records.values()) await addRegistryCandidate(agent.childSessionFile);
  }
  if (candidates.size > 1) throw new StateError("FORK_SOURCE_AMBIGUOUS", `${forkId} resolves to multiple session files`);
  if (missingPath) throw new StateError("FORK_SOURCE_MISSING", missingPath);
  if (!candidates.size) throw new StateError("FORK_SOURCE_NOT_FOUND", forkId);
  return candidates.values().next().value!;
}

function forkSnapshot(text: string, sourcePath: string): { body: string; leafId?: string } {
  const newline = text.indexOf("\n");
  if (newline === -1) throw new StateError("FORK_SOURCE_INVALID", `${sourcePath}: missing complete header`);
  let header: { type?: string; version?: number; id?: string };
  try { header = JSON.parse(text.slice(0, newline)); }
  catch { throw new StateError("FORK_SOURCE_INVALID", `${sourcePath}: invalid header`); }
  if (!header || header.type !== "session" || header.version !== 3 || !header.id) throw new StateError("FORK_SOURCE_INVALID", `${sourcePath}: requires a native v3 session; history is never migrated in place`);
  const body = text.slice(newline + 1);
  if (body && !body.endsWith("\n")) throw new StateError("FORK_SOURCE_INCOMPLETE", `${sourcePath}: final entry is not fully flushed`);
  const entries = new Map<string, NativeEntry>();
  let leafId: string | undefined;
  for (const line of body.split("\n").filter(Boolean)) {
    let entry: NativeEntry;
    try { entry = JSON.parse(line); }
    catch { throw new StateError("FORK_SOURCE_INVALID", `${sourcePath}: invalid JSONL entry`); }
    if (!entry || typeof entry.id !== "string" || entries.has(entry.id) || !(entry.parentId === null || (typeof entry.parentId === "string" && entries.has(entry.parentId)))) {
      throw new StateError("FORK_SOURCE_INVALID", `${sourcePath}: invalid entry ancestry`);
    }
    entries.set(entry.id, entry); leafId = entry.id;
  }
  // Native compaction can retain pre-checkpoint tool calls; validate the effective
  // context rather than treating a compaction entry as an unconditional reset.
  const context = buildContextEntries([...entries.values()] as SessionEntry[], leafId ?? null);
  const pending = new Set<string>();
  for (const entry of context) {
    const message = (entry as NativeEntry).message as { role?: string; content?: unknown; toolCallId?: string; stopReason?: string } | undefined;
    if (message?.role === "assistant") {
      if (message.stopReason === "pending" || message.stopReason === "deferred") throw new StateError("FORK_SOURCE_INCOMPLETE", `${sourcePath}: unfinished assistant response`);
      if (Array.isArray(message.content)) for (const part of message.content) if (part?.type === "toolCall" && typeof part.id === "string") pending.add(part.id);
    }
    if (message?.role === "toolResult" && message.toolCallId) pending.delete(message.toolCallId);
  }
  if (pending.size) throw new StateError("FORK_SOURCE_INCOMPLETE", `${sourcePath}: tool calls have no persisted results`);
  return { body, leafId };
}

/** Copy a persisted snapshot verbatim under a new header, then append the new Agent identity. */
export async function createForkedChildSession(input: { forkId: string; sourceFile: string; cwd: string; sessionDir: string; parentSession: string; parentAgentId: string }): Promise<ChildSessionFile & { fork: AgentForkSource }> {
  const snapshot = forkSnapshot(await readFile(input.sourceFile, "utf8"), input.sourceFile);
  const session = createChildSessionFile(input);
  const fork: AgentForkSource = { agentId: input.forkId, sessionFile: resolve(input.sourceFile), ...(snapshot.leafId ? { entryId: snapshot.leafId } : {}) };
  const transition = {
    type: "custom_message", id: randomUUID(), parentId: snapshot.leafId ?? null, timestamp: new Date().toISOString(),
    customType: AGENT_FORK_MESSAGE_TYPE, display: true,
    content: [
      `You are a new Agent forked from historical Agent/session ${input.forkId}. The inherited history is unchanged.`,
      agentIdentityText(session.sessionId, input.parentAgentId),
      "These are your current coordination identifiers. Earlier identities, messages, requests and child relationships are historical, not pending work. Do not resume old reply obligations or use old message IDs to correlate new replies. The old Agent's descendants and runtime are not yours. Report new work to your current parent; use agent_list if uncertain. Filesystem state is shared and was not rolled back by this fork.",
    ].join("\n\n"),
    details: { agentId: session.sessionId, parentAgentId: input.parentAgentId, fork },
  };
  try { await appendFile(session.sessionFile, `${snapshot.body}${JSON.stringify(transition)}\n`, "utf8"); }
  catch (error) { await rm(session.sessionFile, { force: true }).catch(() => {}); throw error; }
  return { ...session, fork };
}
