import { existsSync } from "node:fs";
import type {
  NativeEntry,
  NativeStatePort,
  PersistenceStatus,
  StateEnvelope,
} from "../core/types.ts";

/** Keep the channel so old readers encounter (and reject) the v2 envelope. */
export const STATE_CUSTOM_TYPE = "pi-subagent.state.v1";
export type ReadStateEnvelope = Omit<StateEnvelope, "version" | "recordType"> & {
  version: 1 | 2;
  recordType: StateEnvelope["recordType"] | "task";
};

export interface SessionManagerLike {
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getEntries(): NativeEntry[];
  appendCustomEntry(customType: string, data?: unknown): string;
}

interface PersistenceSessionView {
  getSessionFile(): string | undefined;
  getEntries(): NativeEntry[];
}

function hasAssistant(entries: readonly NativeEntry[]): boolean {
  return entries.some((entry) => {
    if (entry.type !== "message") return false;
    const data = entry.data as { message?: { role?: string }; role?: string } | undefined;
    const message = (entry as unknown as { message?: { role?: string } }).message;
    return data?.message?.role === "assistant" || data?.role === "assistant" || message?.role === "assistant";
  });
}

function persistenceStatus(session: PersistenceSessionView): PersistenceStatus {
  const path = session.getSessionFile();
  if (!path) return { ready: false, reason: "not_persisted" };
  const entries = session.getEntries();
  if (existsSync(path) || hasAssistant(entries)) return { ready: true, reason: "ready" };
  return { ready: false, reason: "native_buffer_gate" };
}

export class SessionManagerStatePort implements NativeStatePort {
  readonly rootSessionId: string;

  constructor(private readonly session: SessionManagerLike) {
    this.rootSessionId = session.getSessionId();
  }

  readEntries(): readonly NativeEntry[] {
    return this.session.getEntries();
  }

  append<T>(recordType: StateEnvelope<T>["recordType"], data: T, sequence: number): { accepted: true; entryId?: string } {
    const envelope: StateEnvelope<T> = {
      version: 2,
      kind: "pi-subagent-state",
      rootSessionId: this.rootSessionId,
      sequence,
      recordType,
      data,
    };
    return { accepted: true, entryId: this.session.appendCustomEntry(STATE_CUSTOM_TYPE, envelope) };
  }

  persistenceStatus(): PersistenceStatus {
    return persistenceStatus(this.session);
  }
}

export interface ExtensionSessionView extends PersistenceSessionView {
  getSessionId(): string;
}

export interface ExtensionAppendAPI {
  appendEntry<T = unknown>(customType: string, data?: T): void;
}

export class ExtensionStatePort implements NativeStatePort {
  readonly rootSessionId: string;

  constructor(
    private readonly pi: ExtensionAppendAPI,
    private readonly session: ExtensionSessionView,
    private readonly historicalRootSessionId?: string,
  ) {
    this.rootSessionId = historicalRootSessionId ?? session.getSessionId();
  }

  readEntries(): readonly NativeEntry[] {
    return this.session.getEntries();
  }

  append<T>(recordType: StateEnvelope<T>["recordType"], data: T, sequence: number): { accepted: true } {
    if (this.historicalRootSessionId !== undefined) throw new Error("PI_SUBAGENT_FORK_READ_ONLY: historical state cannot be mutated");
    const envelope: StateEnvelope<T> = {
      version: 2,
      kind: "pi-subagent-state",
      rootSessionId: this.rootSessionId,
      sequence,
      recordType,
      data,
    };
    this.pi.appendEntry(STATE_CUSTOM_TYPE, envelope);
    return { accepted: true };
  }

  persistenceStatus(): PersistenceStatus {
    return persistenceStatus(this.session);
  }
}

/** Copied native entries retain their original tree authority, even on CLI resume. */
export function getRecordedRootSessionId(entries: readonly NativeEntry[]): string | undefined {
  const roots = new Set<string>();
  for (const entry of entries) {
    if (entry.customType !== STATE_CUSTOM_TYPE) continue;
    const root = typeof entry.data === "object" && entry.data !== null ? (entry.data as { rootSessionId?: unknown }).rootSessionId : undefined;
    if (typeof root !== "string" || !isStateEnvelope(entry.data, root)) throw new Error("PI_SUBAGENT_STATE_CORRUPT: invalid tree authority record");
    roots.add(root);
  }
  if (roots.size > 1) throw new Error("PI_SUBAGENT_AUTHORITY_AMBIGUOUS: session contains multiple tree authorities");
  return roots.values().next().value;
}

export function isStateEnvelope(value: unknown, rootSessionId: string): value is ReadStateEnvelope {
  if (typeof value !== "object" || value === null) return false;
  const envelope = value as Partial<ReadStateEnvelope>;
  return (envelope.version === 1 || envelope.version === 2) &&
    envelope.kind === "pi-subagent-state" &&
    envelope.rootSessionId === rootSessionId &&
    Number.isSafeInteger(envelope.sequence) && envelope.sequence! > 0 &&
    typeof envelope.recordType === "string" && ["agent", "message", "receipt", "diagnostic", ...(envelope.version === 1 ? ["task"] : [])].includes(envelope.recordType) &&
    "data" in envelope;
}
