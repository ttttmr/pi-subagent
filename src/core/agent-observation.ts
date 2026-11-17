import { BUSY_ACTIVITIES } from "./types.ts";

/** Summary categories describe execution observations, never task outcomes. */
export type AgentStatusBucket = "active" | "idle" | "starting" | "closing" | "stopped" | "closed" | "unknown";

/** Share lifecycle/activity classification across detailed TUI and aggregate RPC views. */
export function agentExecutionObservation(state: unknown, activity?: unknown): { label: unknown; active: boolean; status: AgentStatusBucket } {
  const label = state === "open" && activity !== undefined ? activity : state;
  const busy = BUSY_ACTIVITIES.some((value) => value === label);
  const status: AgentStatusBucket = busy ? "active"
    : label === "idle" || label === "starting" || label === "closing" || label === "stopped" || label === "closed" ? label : "unknown";
  return { label, active: busy || label === "starting" || label === "closing", status };
}
