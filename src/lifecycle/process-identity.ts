import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

/** Returns a PID start identity so a reused PID cannot satisfy parent liveness. */
export function getProcessIdentity(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      return fields[19];
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" }).trim() || undefined;
  } catch { return undefined; }
}

/**
 * True only on evidence that the process with this start identity is gone: the PID no longer exists, or
 * it now belongs to a process with a different, readable start identity. A failed lookup is not evidence.
 */
export function isProcessGone(pid: number, identity: string): boolean {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; }
  const current = getProcessIdentity(pid);
  return current !== undefined && current !== identity;
}
