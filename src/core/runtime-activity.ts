import type { AgentActivity } from "./types.ts";
import { formatToolActivity } from "./tool-activity.ts";

const PI_RUNTIME_ACTIVITIES = {
  agent_start: "generating",
  tool_execution_start: "tool",
  tool_execution_end: "generating",
  auto_compaction_start: "compacting",
  auto_compaction_end: "generating",
  auto_retry_start: "retrying",
  auto_retry_end: "generating",
} as const satisfies Record<string, AgentActivity>;

/** Map Pi extension/RPC events to the same activity; unsupported events carry no observation. */
export function piRuntimeActivity(event: { type: string; toolName?: unknown; args?: unknown }): { activity: AgentActivity; toolName?: string } | undefined {
  if (!Object.hasOwn(PI_RUNTIME_ACTIVITIES, event.type)) return;
  const activity = PI_RUNTIME_ACTIVITIES[event.type as keyof typeof PI_RUNTIME_ACTIVITIES];
  return {
    activity,
    ...(event.type === "tool_execution_start" && typeof event.toolName === "string" ? { toolName: formatToolActivity(event.toolName, event.args) } : {}),
  };
}
