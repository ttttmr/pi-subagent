import { closeSync, existsSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const HEADER_SCAN_BYTES = 64 * 1024;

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

/** Allocate a child session file and write its Pi-native header (never overwrites an existing file). */
export function createChildSessionFile(input: { cwd: string; sessionDir: string; parentSession?: string }): ChildSessionFile {
  const { sessionId, sessionFile, header } = buildSession(input.cwd, input.sessionDir, input.parentSession);
  writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, { flag: "wx" });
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
    const { header } = buildSession(input.cwd, dirname(input.sessionFile), input.parentSession, input.sessionId);
    writeFileSync(input.sessionFile, `${JSON.stringify(header)}\n`, { flag: "wx" });
    return;
  }
  if (!hasSessionHeader(readFirstLine(input.sessionFile))) throw new Error(`PI_SUBAGENT_CHILD_SESSION_INVALID: ${input.sessionFile} has no session header`);
}
