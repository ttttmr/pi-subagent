import { randomUUID } from "node:crypto";
import type { NativeEntry, NativeStatePort, PersistenceStatus, StateEnvelope } from "../core/types.ts";
import { STATE_CUSTOM_TYPE } from "./state-store.ts";

export class FakeNativeStatePort implements NativeStatePort {
  readonly entries: NativeEntry[] = [];
  private ready: boolean;
  readonly rootSessionId: string;

  constructor(options: { rootSessionId?: string; ready?: boolean } = {}) {
    this.rootSessionId = options.rootSessionId ?? `root_${randomUUID()}`;
    this.ready = options.ready ?? true;
  }

  setPersistenceReady(ready: boolean): void {
    this.ready = ready;
  }

  readEntries(): readonly NativeEntry[] {
    return this.entries;
  }

  append<T>(recordType: StateEnvelope<T>["recordType"], data: T, sequence: number): { accepted: true; entryId?: string } {
    if (!this.ready) throw new Error("fake native persistence unavailable");
    const envelope: StateEnvelope<T> = {
      version: 2,
      kind: "pi-subagent-state",
      rootSessionId: this.rootSessionId,
      sequence,
      recordType,
      data,
    };
    const id = `entry_${this.entries.length + 1}`;
    this.entries.push({ type: "custom", customType: STATE_CUSTOM_TYPE, data: envelope, id, parentId: null });
    return { accepted: true, entryId: id };
  }

  persistenceStatus(): PersistenceStatus {
    return this.ready ? { ready: true, reason: "ready" } : { ready: false, reason: "native_buffer_gate" };
  }
}
