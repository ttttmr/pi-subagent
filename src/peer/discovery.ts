import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PEER_ROOT_SESSION_ID_PATTERN } from "../core/types.ts";
import { peerInfo } from "./client.ts";
import { isSafePeerSocket } from "./socket-safety.ts";
export { isSafePeerSocket } from "./socket-safety.ts";
import type { PeerInfoResultFrame } from "./protocol.ts";

/** Directory shared by every root's socket. Peers are enabled only when it is private to this user. */
export type DirectoryCheck = { safe: true } | { safe: false; reason: string };

/**
 * `mkdir({ mode })` only applies to a directory it creates, so an existing directory is never
 * vetted by it. Peers send message bodies to whatever answers on a socket found here, so require
 * a real directory, owned by this user, with no group/other access.
 */
export function checkPeerDirectory(directory: string, uid: number | undefined = process.getuid?.()): DirectoryCheck {
  let stat;
  try { stat = lstatSync(directory); } catch (error) { return { safe: false, reason: `cannot stat directory: ${(error as NodeJS.ErrnoException).code ?? "error"}` }; }
  if (stat.isSymbolicLink()) return { safe: false, reason: "directory is a symlink" };
  if (!stat.isDirectory()) return { safe: false, reason: "path is not a directory" };
  if (uid !== undefined && stat.uid !== uid) return { safe: false, reason: "directory is owned by another user" };
  if ((stat.mode & 0o077) !== 0) return { safe: false, reason: "directory is accessible to group or others" };
  return { safe: true };
}

/** Candidate socket keys: real sockets owned by this user whose names match the strict key pattern. */
export function listPeerSocketKeys(directory: string, selfRootSessionId: string, uid: number | undefined = process.getuid?.()): string[] {
  let names: string[];
  try { names = readdirSync(directory); } catch { return []; }
  const keys: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".sock")) continue;
    const key = name.slice(0, -".sock".length);
    if (key === selfRootSessionId || !PEER_ROOT_SESSION_ID_PATTERN.test(key)) continue;
    if (!isSafePeerSocket(join(directory, name), uid)) continue;
    keys.push(key);
  }
  return keys;
}

export const PEER_DISCOVERY_CONCURRENCY = 8;
export const PEER_DISCOVERY_BUDGET_MS = 3_000;
export const PEER_RESOLVE_CACHE_MS = 5_000;

export interface DiscoveredPeer extends PeerInfoResultFrame {}

/**
 * Probe every candidate with a bounded pool and an overall budget. A dead socket, a timeout, an invalid
 * answer, or an answer whose rootSessionId differs from its file name is simply not listed. Stale socket
 * files are never deleted: probing races a root that is restarting.
 */
export async function discoverPeers(directory: string, selfRootSessionId: string, options: { concurrency?: number; budgetMs?: number; probeTimeoutMs?: number; probe?: typeof peerInfo } = {}): Promise<DiscoveredPeer[]> {
  const probe = options.probe ?? peerInfo;
  const keys = listPeerSocketKeys(directory, selfRootSessionId);
  const found: DiscoveredPeer[] = [];
  const deadline = Date.now() + (options.budgetMs ?? PEER_DISCOVERY_BUDGET_MS);
  let next = 0;
  const worker = async () => {
    while (next < keys.length && Date.now() < deadline) {
      const key = keys[next++]!;
      try {
        const info = await probe(directory, key, Math.min(options.probeTimeoutMs ?? 1_000, Math.max(1, deadline - Date.now())));
        if (info.rootSessionId === key && info.rootSessionId !== selfRootSessionId) found.push(info);
      } catch { /* not a live peer */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency ?? PEER_DISCOVERY_CONCURRENCY, keys.length) }, worker));
  return found;
}

/** Resolves a logical agentId to a live peer. The cache only saves a scan: every send re-verifies identity. */
export class PeerResolver {
  private cache?: { at: number; peers: DiscoveredPeer[] };
  constructor(private readonly directory: string, private readonly selfRootSessionId: string, private readonly now: () => number = Date.now, private readonly discover: typeof discoverPeers = discoverPeers) {}
  invalidate(): void { this.cache = undefined; }
  async list(refresh = false): Promise<DiscoveredPeer[]> {
    if (!refresh && this.cache && this.now() - this.cache.at < PEER_RESOLVE_CACHE_MS) return this.cache.peers;
    const peers = await this.discover(this.directory, this.selfRootSessionId);
    this.cache = { at: this.now(), peers };
    return peers;
  }
  async resolve(agentId: string): Promise<DiscoveredPeer | undefined> {
    const cached = (await this.list()).find((peer) => peer.agentId === agentId);
    if (cached) return cached;
    // A miss on a cached list may only mean the list is stale.
    return (await this.list(true)).find((peer) => peer.agentId === agentId);
  }
}
