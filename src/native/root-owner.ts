import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getProcessIdentity } from "../lifecycle/process-identity.ts";

interface OwnerMarker {
  pid: number;
  rootSessionId: string;
  connectionId: string;
  /** PID start identity; distinguishes a live owner from a reused PID. */
  pidIdentity?: string;
}

/** Malformed markers younger than this may be a concurrent acquirer's mid-write. */
const STALE_MARKER_GRACE_MS = 10_000;

export class RootOwnerLock {
  private fd?: number;
  private held = false;

  constructor(readonly lockPath: string, readonly owner: { pid: number; rootSessionId: string; connectionId: string }) {}

  acquire(): void {
    if (this.held) return;
    mkdirSync(dirname(this.lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        this.fd = openSync(this.lockPath, "wx", 0o600);
        break;
      } catch (error) {
        // Markers survive owners that exit without release (kill, crash, power
        // loss). Reclaim only a provably stale marker, then retry once; a live
        // or unverifiable owner keeps the conflict explicit.
        if (attempt > 0 || !this.reclaimStaleOwner()) {
          throw new Error(`ROOT_OWNER_CONFLICT: ${this.lockPath}: ${String(error)}`);
        }
      }
    }
    if (this.fd === undefined) throw new Error(`ROOT_OWNER_CONFLICT: ${this.lockPath}`);
    try {
      const marker: OwnerMarker = { ...this.owner, pidIdentity: getProcessIdentity(this.owner.pid) };
      writeFileSync(this.fd, `${JSON.stringify(marker)}\n`, "utf8");
      this.held = true;
    } catch (error) {
      // Only remove a marker created by this acquisition, never another owner’s.
      closeSync(this.fd);
      this.fd = undefined;
      unlinkSync(this.lockPath);
      throw new Error(`ROOT_OWNER_WRITE_FAILED: ${this.lockPath}: ${String(error)}`);
    }
  }

  /**
   * Removes the marker only when its recorded owner is provably gone: the PID
   * no longer exists, or a since-reused PID now runs a different process
   * identity. A live owner keeps its marker; so does an unreadable one still
   * inside the mid-write window of a concurrent acquisition.
   */
  private reclaimStaleOwner(): boolean {
    let marker: Partial<OwnerMarker> | undefined;
    try {
      const record: unknown = JSON.parse(readFileSync(this.lockPath, "utf8"));
      if (typeof record === "object" && record !== null) marker = record as Partial<OwnerMarker>;
    } catch { /* unreadable markers are judged by age below */ }
    const pid = marker?.pid;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      const liveIdentity = getProcessIdentity(pid);
      if (liveIdentity !== undefined && (typeof marker?.pidIdentity !== "string" || liveIdentity === marker.pidIdentity)) return false;
      try { unlinkSync(this.lockPath); return true; } catch { return false; }
    }
    try {
      if (Date.now() - statSync(this.lockPath).mtimeMs < STALE_MARKER_GRACE_MS) return false;
      unlinkSync(this.lockPath);
      return true;
    } catch { return false; }
  }

  release(): void {
    if (!this.held) return;
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
    try { unlinkSync(this.lockPath); } catch { /* keep release idempotent */ }
    this.held = false;
  }
}
