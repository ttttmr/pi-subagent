import { readdirSync } from "node:fs";
import { removeOwnFifo } from "../lifecycle/private-dir.ts";
import { releaseOwnerMarker } from "./root-owner.ts";
import { addPendingExits, readPendingExits, writePendingExits } from "./pending-exit.ts";
import { join } from "node:path";
import type { AgentRecord, AgentRuntime, AgentRuntimeHandoff, RuntimeAbortResult, RuntimeLifecycleEvent, RuntimeObservation } from "../core/types.ts";
import type { BoxHandoff } from "../core/message-box.ts";
import type { RpcHandoffRecord } from "../rpc/client.ts";
import { getProcessIdentity, isProcessGone } from "../lifecycle/process-identity.ts";

/**
 * Root reload carries live children across extension code generations. The old generation tears down
 * every object it created and deposits only plain data here; the new generation takes it back by root
 * session ID. Kept in process memory only: it contains bridge secrets and must never reach the session.
 */
export const RELOAD_HANDOFF_VERSION = 1;
/** Without a taker in this window the reload failed after shutdown; the deposited children are ended. */
export const RELOAD_HANDOFF_TIMEOUT_MS = 10_000;
/** How often a retained deposit checks whether its children are all gone. */
const RETAINED_RESOLVE_POLL_MS = 1_000;

export interface RootReloadHandoff {
  version: number;
  rootSessionId: string;
  bridgePath: string;
  createdAt: string;
  agents: AgentRuntimeHandoff[];
  /** The root session's own inbox items not yet committed to its session (pending, paused or unconfirmed). */
  rootInbox?: BoxHandoff;
  /** Primitive timer id of the fallback, so a later generation can cancel it without old objects. */
  fallbackTimer?: number;
  /**
   * Kept after a writable root's startup failed with it in hand: no kill timer, taken by the next start of
   * this session for any reason. Unreached children exit on their own once their reconnect grace runs out.
   */
  retained?: boolean;
  /** Ordering of deposits: a lower claim never replaces a higher one. */
  claim?: number;
  /** A retained deposit keeps the tree's owner marker on disk, so no other process takes the tree meanwhile. */
  ownerLock?: { path: string; connectionId: string };
  /** The tree's pending-exit ledger, where a retained deposit's children are recorded. */
  pendingPath?: string;
  /** Primitive id of the retained deposit's resolution poll. */
  resolveTimer?: number;
}

const CLAIM_KEY = Symbol.for("pi-subagents.reload-handoff-claim");
function nextClaim(): number {
  const holder = globalThis as unknown as Record<symbol, number | undefined>;
  return (holder[CLAIM_KEY] = (holder[CLAIM_KEY] ?? 0) + 1);
}
const sameProcess = (a: AgentRuntimeHandoff, b: AgentRuntimeHandoff) => a.rpc.pid === b.rpc.pid && a.rpc.processIdentity === b.rpc.processIdentity;
/** End the processes only the replaced deposit refers to; anything the winner also refers to is the winner's. */
function retire(loser: RootReloadHandoff, winner: RootReloadHandoff): void {
  clearTimeout(loser.fallbackTimer); clearInterval(loser.resolveTimer);
  terminateHandedOffChildren(loser.agents.filter((agent) => !winner.agents.some((other) => sameProcess(agent, other))));
  if (loser.ownerLock && loser.ownerLock.connectionId !== winner.ownerLock?.connectionId) releaseOwnerMarker(loser.ownerLock.path, loser.ownerLock.connectionId);
}

const HANDOFF_KEY = Symbol.for("pi-subagents.reload-handoff");

function deposits(): Record<string, RootReloadHandoff> {
  const holder = globalThis as unknown as Record<symbol, Record<string, RootReloadHandoff> | undefined>;
  return (holder[HANDOFF_KEY] ??= {});
}

export function depositReloadHandoff(record: Omit<RootReloadHandoff, "fallbackTimer" | "version" | "createdAt" | "claim">, timeoutMs = RELOAD_HANDOFF_TIMEOUT_MS): void {
  const store = deposits();
  const previous = store[record.rootSessionId];
  const entry: RootReloadHandoff = { version: RELOAD_HANDOFF_VERSION, createdAt: new Date().toISOString(), ...record, claim: nextClaim() };
  if (previous) retire(previous, entry);
  const timer = setTimeout(() => {
    if (store[record.rootSessionId] !== entry) return;
    delete store[record.rootSessionId];
    terminateHandedOffChildren(entry.agents);
  }, timeoutMs);
  timer.unref?.();
  entry.fallbackTimer = Number(timer);
  store[record.rootSessionId] = entry;
}

/**
 * A writable root's startup failed after taking the deposit: keep it for the next start of this session
 * instead of ending children blind, so they stay accounted for (open, re-adopted or confirmed gone).
 */
export function retainReloadHandoff(entry: RootReloadHandoff, extras: { ownerLock?: { path: string; connectionId: string }; pendingPath?: string } = {}): void {
  const store = deposits();
  const pendingPath = extras.pendingPath ?? entry.pendingPath;
  // Recorded first: whatever happens to this deposit, the next owner of the tree knows these processes.
  if (pendingPath) addPendingExits(pendingPath, entry.agents.map((agent) => ({ agentId: agent.agentId, pid: agent.rpc.pid, processIdentity: agent.rpc.processIdentity, fifoIn: agent.rpc.fifoIn, fifoOut: agent.rpc.fifoOut })));
  const retained: RootReloadHandoff = { ...entry, fallbackTimer: undefined, retained: true, ownerLock: extras.ownerLock ?? entry.ownerLock, pendingPath, claim: entry.claim ?? 0 };
  const current = store[entry.rootSessionId];
  // A newer deposit (a later generation's) wins; this late retain must not roll it back.
  if (current && current.claim !== retained.claim && (current.claim ?? 0) > (retained.claim ?? 0)) { retire(retained, current); return; }
  if (current && current.claim !== retained.claim) retire(current, retained);
  clearInterval(current?.resolveTimer);
  // Once every child is confirmed gone nothing is left to protect: free the tree and prune the ledger.
  const timer = setInterval(() => {
    if (store[entry.rootSessionId] !== retained) { clearInterval(timer); return; }
    if (!retained.agents.every((agent) => isProcessGone(agent.rpc.pid, agent.rpc.processIdentity))) return;
    clearInterval(timer);
    delete store[entry.rootSessionId];
    if (retained.ownerLock) releaseOwnerMarker(retained.ownerLock.path, retained.ownerLock.connectionId);
    if (pendingPath) writePendingExits(pendingPath, readPendingExits(pendingPath).filter((record) => !isProcessGone(record.pid, record.processIdentity)));
  }, RETAINED_RESOLVE_POLL_MS);
  timer.unref?.();
  retained.resolveTimer = Number(timer);
  store[entry.rootSessionId] = retained;
}

/**
 * Take (and remove) the deposit for this root: a reload's deposit only on a reload start, a retained one on
 * any start. A deposit from another format version is ended instead.
 */
export function takeReloadHandoff(rootSessionId: string, reason = "reload"): RootReloadHandoff | undefined {
  const store = deposits();
  const entry = store[rootSessionId];
  if (!entry || (reason !== "reload" && !entry.retained)) return undefined;
  delete store[rootSessionId];
  clearTimeout(entry.fallbackTimer);
  clearInterval(entry.resolveTimer);
  if (entry.version !== RELOAD_HANDOFF_VERSION) { terminateHandedOffChildren(entry.agents); return undefined; }
  return entry;
}

/**
 * End children nobody will adopt: SIGTERM only the process whose start identity still matches, then
 * remove its FIFOs. Each child is handled on its own, so one failure cannot stop the rest. A child that
 * ignores SIGTERM still exits on its own: with no parent generation listening, its bridge reconnect
 * grace runs out and it treats the parent as lost.
 */
export function terminateHandedOffChildren(agents: readonly AgentRuntimeHandoff[]): void {
  for (const agent of agents) {
    try { signalByIdentity(agent.rpc, "SIGTERM"); } catch { /* reported by the child's own exit path */ }
    for (const path of [agent.rpc.fifoIn, agent.rpc.fifoOut]) removeOwnFifo(path);
  }
}

function signalByIdentity(record: Pick<RpcHandoffRecord, "pid" | "processIdentity">, signal: NodeJS.Signals): boolean {
  if (getProcessIdentity(record.pid) !== record.processIdentity) return false;
  try { process.kill(record.pid, signal); return true; } catch { return false; }
}

/** SIGTERM by identity and wait for the exit; resolves true only when that process is confirmed gone. */
export async function terminateAndConfirm(record: Pick<RpcHandoffRecord, "pid" | "processIdentity">, timeoutMs: number): Promise<boolean> {
  signalByIdentity(record, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // A failed identity lookup is not an exit: only evidence confirms one.
    if (isProcessGone(record.pid, record.processIdentity)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Remove FIFOs in a tree's private directory except those of children being handed over. */
export function removeStaleFifos(dir: string, keep: readonly AgentRuntimeHandoff[]): void {
  const kept = new Set(keep.flatMap((agent) => [agent.rpc.fifoIn, agent.rpc.fifoOut]));
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    if ((name.endsWith(".rpc-in") || name.endsWith(".rpc-out")) && !kept.has(path)) removeOwnFifo(path);
  }
}

/**
 * Owner of a handed-over process this generation cannot drive (no runtime could be built for it, or no
 * usable FIFO directory). It keeps the process accountable: close revokes the credentials this generation
 * registered, ends the process by identity and reports an exit only on evidence. While unconfirmed it stays
 * registered, so the Agent is unknown with an owner a later close can retry.
 */
export class HandedProcessOwner implements AgentRuntime {
  constructor(private readonly handoff: AgentRuntimeHandoff, private readonly revoke: () => void, private readonly timeoutMs = 5_000) {}
  async start(): Promise<RuntimeObservation> { throw new Error("PI_SUBAGENT_HANDOFF_UNAVAILABLE: a process that could not be reattached is only ended"); }
  pendingExit() { const { pid, processIdentity, fifoIn, fifoOut } = this.handoff.rpc; return { pid, processIdentity, fifoIn, fifoOut }; }
  async send() { return { delivered: false, error: "PI_SUBAGENT_CHILD_DISCONNECTED" }; }
  async abort(): Promise<RuntimeAbortResult> { return { accepted: false, observedAt: new Date().toISOString(), error: "PI_SUBAGENT_ABORT_DISCONNECTED" }; }
  onLifecycleEvent(_listener: (event: RuntimeLifecycleEvent) => void): () => void { return () => {}; }
  async close(_agent: AgentRecord): Promise<{ exited: boolean; observedAt: string }> {
    try { this.revoke(); } catch { /* revocation is best effort; the exit is what is confirmed */ }
    const exited = await terminateAndConfirm(this.handoff.rpc, this.timeoutMs);
    if (exited) for (const path of [this.handoff.rpc.fifoIn, this.handoff.rpc.fifoOut]) if (path) removeOwnFifo(path);
    return { exited, observedAt: new Date().toISOString() };
  }
}
