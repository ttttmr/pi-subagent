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

/** An inconclusive identity lookup must not reclaim a PID that still exists. */
function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class RootOwnerLock {
  private fd?: number;
  private held = false;
  /** Set when this lock took over a marker it left on disk earlier in this process (see adoptExisting). */
  private adoptedConnectionId?: string;

  constructor(readonly lockPath: string, readonly owner: { pid: number; rootSessionId: string; connectionId: string }) {}

  /** The connection id written in the marker this lock holds. */
  get heldConnectionId(): string { return this.adoptedConnectionId ?? this.owner.connectionId; }

  /**
   * Take over a marker this process kept on disk on purpose (a failed startup retained its children): only
   * when it names this PID and that connection id. Returns false, changing nothing, otherwise.
   */
  adoptExisting(connectionId: string): boolean {
    if (this.held) return true;
    try {
      const marker = JSON.parse(readFileSync(this.lockPath, "utf8")) as Partial<OwnerMarker>;
      if (marker.pid !== this.owner.pid || marker.connectionId !== connectionId) return false;
    } catch { return false; }
    this.adoptedConnectionId = connectionId;
    this.held = true;
    return true;
  }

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
    let raw: string;
    try { raw = readFileSync(this.lockPath, "utf8"); } catch { return true; }
    let marker: Partial<OwnerMarker> | undefined;
    try {
      const record: unknown = JSON.parse(raw);
      if (typeof record === "object" && record !== null) marker = record as Partial<OwnerMarker>;
    } catch { /* malformed markers are judged by age below */ }
    const pid = marker?.pid;
    let stale: boolean;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      const liveIdentity = getProcessIdentity(pid);
      // Identity lookup can fail transiently for a live process, so an absent
      // identity only proves death when the PID itself is gone (ESRCH).
      stale = liveIdentity === undefined ? !processAlive(pid) : typeof marker?.pidIdentity === "string" && liveIdentity !== marker.pidIdentity;
    } else {
      try { stale = Date.now() - statSync(this.lockPath).mtimeMs >= STALE_MARKER_GRACE_MS; }
      catch { return true; }
    }
    if (!stale) return false;
    // connectionId is unique per acquisition, so identical bytes still name
    // the marker just judged stale; a swapped-in live marker is never removed.
    try { if (readFileSync(this.lockPath, "utf8") !== raw) return false; } catch { return true; }
    try { unlinkSync(this.lockPath); return true; } catch { return false; }
  }

  release(): void {
    if (!this.held) return;
    if (this.fd !== undefined) try { closeSync(this.fd); } catch { /* exit-path teardown must not throw */ }
    this.fd = undefined;
    // A marker swapped under this owner (residual reclaim race, external
    // cleanup) belongs to its new owner; remove only this generation's.
    try {
      const record: unknown = JSON.parse(readFileSync(this.lockPath, "utf8"));
      if (typeof record === "object" && record !== null && (record as Partial<OwnerMarker>).connectionId === this.heldConnectionId) unlinkSync(this.lockPath);
    } catch { /* keep release idempotent */ }
    this.held = false;
  }
}

/** Remove a marker by data alone (no lock object): only while it still names this connection id. */
export function releaseOwnerMarker(lockPath: string, connectionId: string): void {
  try {
    const marker = JSON.parse(readFileSync(lockPath, "utf8")) as Partial<OwnerMarker>;
    if (marker.connectionId === connectionId) unlinkSync(lockPath);
  } catch { /* gone or replaced: nothing of ours to remove */ }
}
