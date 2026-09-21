import { boundedText } from "./types.ts";

const TOOL_ACTIVITY_TEXT_MAX = 128;
const TOOL_ARGUMENT_PRIORITY = ["command", "path", "file_path", "filePath", "pattern", "query", "url", "name", "agentId", "cwd"] as const;
const TOOL_ARGUMENT_OMIT = new Set(["content", "oldText", "newText", "prompt", "text"]);

function compactToolValue(value: unknown): string | undefined {
  if (typeof value === "string") return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return;
}

/** Format tool execution details for the live Agent row, including Bash commands and useful scalar arguments. */
export function formatToolActivity(toolName: unknown, args: unknown): string {
  const name = compactToolValue(toolName) || "tool";
  if (!args || typeof args !== "object" || Array.isArray(args)) return name;
  const record = args as Record<string, unknown>;
  const keys = [
    ...TOOL_ARGUMENT_PRIORITY.filter((key) => Object.hasOwn(record, key)),
    ...Object.keys(record).filter((key) => !TOOL_ARGUMENT_PRIORITY.includes(key as typeof TOOL_ARGUMENT_PRIORITY[number]) && !TOOL_ARGUMENT_OMIT.has(key)),
  ];
  const details = keys.map((key) => {
    const value = compactToolValue(record[key]);
    return value ? `${key}=${value}` : undefined;
  }).filter((value): value is string => value !== undefined).slice(0, 3).join(", ");
  const text = name === "bash" && compactToolValue(record.command)
    ? `${name}: ${compactToolValue(record.command)}`
    : details ? `${name}: ${details}` : name;
  return boundedText(text, TOOL_ACTIVITY_TEXT_MAX, name);
}
