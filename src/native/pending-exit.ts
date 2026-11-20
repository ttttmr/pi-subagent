import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

/**
 * The tree's ledger of processes it gave up driving without proof that they exited: after a failed
 * startup, an unconfirmed close at shutdown, or an owner that could not finish before its generation ended.
 * Plain data beside the root session file (no secrets, no message bodies), so the next owner of the tree —
 * in this process or another — keeps those Agents unknown and ends each process by identity before anything
 * can wake them. An entry leaves only on evidence of exit.
 */
export interface PendingExitRecord { agentId: string; pid: number; processIdentity: string; fifoIn?: string; fifoOut?: string }

export function pendingExitPath(rootSessionFile: string): string { return `${rootSessionFile}.pi-subagent-pending`; }

export function readPendingExits(path: string): PendingExitRecord[] {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { return []; }
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is PendingExitRecord => typeof item === "object" && item !== null
      && typeof item.agentId === "string" && item.agentId.length > 0 && item.agentId.length <= 256
      && Number.isInteger(item.pid) && item.pid > 0 && typeof item.processIdentity === "string" && item.processIdentity.length > 0
      && (item.fifoIn === undefined || typeof item.fifoIn === "string") && (item.fifoOut === undefined || typeof item.fifoOut === "string"));
  } catch { return []; }
}

/** Replace the ledger (atomically); an empty ledger removes the file. */
export function writePendingExits(path: string, records: readonly PendingExitRecord[]): void {
  const unique = [...new Map(records.map((record) => [`${record.agentId}:${record.pid}:${record.processIdentity}`, record])).values()];
  if (!unique.length) { try { rmSync(path, { force: true }); } catch { /* best effort */ } return; }
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(unique)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export function addPendingExits(path: string, records: readonly PendingExitRecord[]): void {
  if (records.length) writePendingExits(path, [...readPendingExits(path), ...records]);
}
