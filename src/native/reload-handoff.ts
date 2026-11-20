import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AgentRuntimeHandoff } from "../core/types.ts";
import { getProcessIdentity } from "../lifecycle/process-identity.ts";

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
  /** Primitive timer id of the fallback, so a later generation can cancel it without old objects. */
  fallbackTimer?: number;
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

/** Take (and remove) the deposit for this root; a deposit from another format version is ended instead. */
export function takeReloadHandoff(rootSessionId: string): RootReloadHandoff | undefined {
  const store = deposits();
  const entry = store[rootSessionId];
  if (!entry) return undefined;
  delete store[rootSessionId];
  clearTimeout(entry.fallbackTimer);
  if (entry.version !== RELOAD_HANDOFF_VERSION) { terminateHandedOffChildren(entry.agents); return undefined; }
  return entry;
}

/** End children nobody will adopt: SIGTERM only the process whose start identity still matches. */
export function terminateHandedOffChildren(agents: readonly AgentRuntimeHandoff[]): void {
  for (const agent of agents) {
    const { pid, processIdentity, fifoIn, fifoOut } = agent.rpc;
    if (getProcessIdentity(pid) === processIdentity) { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } }
    for (const path of [fifoIn, fifoOut]) rmSync(path, { force: true });
  }
}

/** Remove FIFOs in a tree's private directory except those of children being handed over. */
export function removeStaleFifos(dir: string, keep: readonly AgentRuntimeHandoff[]): void {
  const kept = new Set(keep.flatMap((agent) => [agent.rpc.fifoIn, agent.rpc.fifoOut]));
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const path = join(dir, name);
    if ((name.endsWith(".rpc-in") || name.endsWith(".rpc-out")) && !kept.has(path)) rmSync(path, { force: true });
  }
}
