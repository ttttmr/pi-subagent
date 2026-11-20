import { lstatSync, mkdirSync } from "node:fs";

export type PrivateDirectoryCheck = { safe: true } | { safe: false; reason: string };

/** A directory only this user can enter: a real directory (no symlink), owned by us, no group/other bits. */
export function checkPrivateDirectory(directory: string, uid: number | undefined = process.getuid?.()): PrivateDirectoryCheck {
  let stat;
  try { stat = lstatSync(directory); } catch (error) { return { safe: false, reason: `cannot stat directory: ${(error as NodeJS.ErrnoException).code ?? "error"}` }; }
  if (stat.isSymbolicLink()) return { safe: false, reason: "directory is a symlink" };
  if (!stat.isDirectory()) return { safe: false, reason: "path is not a directory" };
  if (uid !== undefined && stat.uid !== uid) return { safe: false, reason: "directory is owned by another user" };
  if ((stat.mode & 0o077) !== 0) return { safe: false, reason: "directory is accessible to group or others" };
  return { safe: true };
}

/**
 * Create (0700) when missing, then verify. `mkdir` never changes an existing directory's mode or owner,
 * so an existing one is accepted only when it already passes the check.
 */
export function ensurePrivateDirectory(directory: string): PrivateDirectoryCheck {
  try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch (error) { return { safe: false, reason: `cannot create directory: ${(error as NodeJS.ErrnoException).code ?? "error"}` }; }
  return checkPrivateDirectory(directory);
}
