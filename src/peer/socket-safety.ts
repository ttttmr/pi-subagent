import { lstatSync } from "node:fs";

/** A real socket (not a symlink or plain file) owned by this user; the check applied at use time as well as at scan time. */
export function isSafePeerSocket(path: string, uid: number | undefined = process.getuid?.()): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isSocket() && (uid === undefined || stat.uid === uid);
  } catch { return false; }
}
