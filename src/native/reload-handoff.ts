import { readdirSync } from "node:fs";
import { removeOwnFifo } from "../lifecycle/private-dir.ts";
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
}

const HANDOFF_KEY = Symbol.for("pi-subagents.reload-handoff");

function deposits(): Record<string, RootReloadHandoff> {
  const holder = globalThis as unknown as Record<symbol, Record<string, RootReloadHandoff> | undefined>;
  return (holder[HANDOFF_KEY] ??= {});
}

export function depositReloadHandoff(record: Omit<RootReloadHandoff, "fallbackTimer" | "version" | "createdAt">, timeoutMs = RELOAD_HANDOFF_TIMEOUT_MS): void {
  const store = deposits();
  const previous = store[record.rootSessionId];
  if (previous) { clearTimeout(previous.fallbackTimer); terminateHandedOffChildren(previous.agents); }
  const entry: RootReloadHandoff = { version: RELOAD_HANDOFF_VERSION, createdAt: new Date().toISOString(), ...record };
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
export function retainReloadHandoff(entry: RootReloadHandoff): void {
  const store = deposits();
  const previous = store[entry.rootSessionId];
  if (previous && previous !== entry) { clearTimeout(previous.fallbackTimer); terminateHandedOffChildren(previous.agents); }
  store[entry.rootSessionId] = { ...entry, fallbackTimer: undefined, retained: true };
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
  async send() { return { delivered: false, error: "PI_SUBAGENT_CHILD_DISCONNECTED" }; }
  async abort(): Promise<RuntimeAbortResult> { return { accepted: false, observedAt: new Date().toISOString(), error: "PI_SUBAGENT_ABORT_DISCONNECTED" }; }
  onLifecycleEvent(_listener: (event: RuntimeLifecycleEvent) => void): () => void { return () => {}; }
  async close(_agent: AgentRecord): Promise<{ exited: boolean; observedAt: string }> {
    try { this.revoke(); } catch { /* revocation is best effort; the exit is what is confirmed */ }
    const exited = await terminateAndConfirm(this.handoff.rpc, this.timeoutMs);
    if (exited) for (const path of [this.handoff.rpc.fifoIn, this.handoff.rpc.fifoOut]) removeOwnFifo(path);
    return { exited, observedAt: new Date().toISOString() };
  }
}
