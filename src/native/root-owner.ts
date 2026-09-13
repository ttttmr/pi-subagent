import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export class RootOwnerLock {
  private fd?: number;
  private held = false;

  constructor(readonly lockPath: string, readonly owner: { pid: number; rootSessionId: string; connectionId: string }) {}

  acquire(): void {
    if (this.held) return;
    mkdirSync(dirname(this.lockPath), { recursive: true });
    try {
      this.fd = openSync(this.lockPath, "wx", 0o600);
    } catch (error) {
      throw new Error(`ROOT_OWNER_CONFLICT: ${this.lockPath}: ${String(error)}`);
    }
    try {
      writeFileSync(this.fd, `${JSON.stringify(this.owner)}\n`, "utf8");
      this.held = true;
    } catch (error) {
      // Only remove a marker created by this acquisition, never another owner’s.
      closeSync(this.fd);
      this.fd = undefined;
      unlinkSync(this.lockPath);
      throw new Error(`ROOT_OWNER_WRITE_FAILED: ${this.lockPath}: ${String(error)}`);
    }
  }

  release(): void {
    if (!this.held) return;
    if (this.fd !== undefined) closeSync(this.fd);
    this.fd = undefined;
    try { unlinkSync(this.lockPath); } catch { /* keep release idempotent */ }
    this.held = false;
  }
}
