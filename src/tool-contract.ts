import { Type, type Static } from "typebox";
import { AGENT_STATES, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS, boundedText } from "./core/types.ts";

const id = Type.String({ minLength: 1 });
// Optional free-text fields accept "" as "omitted"; prepareArguments deletes them
// before validation, but forced-schema providers must be able to send the value at all.
const optionalId = Type.String();
// Keep an omission value in the enum even when a provider requires every field.
const optionalThinking = Type.Optional(Type.Union([Type.Literal(""), Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")], { description: 'Omit or pass "" for no thinking override: agent_create uses the profile/caller/model default; agent_config leaves thinking unspecified. Explicit levels override.' }));
const pageQuery = { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), page: Type.Optional(Type.Integer({ minimum: 1 })), order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])) };
const agentState = Type.Union(AGENT_STATES.map((state) => Type.Literal(state)));
const expectsReply = Type.Optional(Type.Boolean({ description: "Request a correlated reply; omitted means an ordinary notification or progress report and creates no watchdog." }));
const replyToMessageId = Type.Optional(Type.String({ description: "Copy verbatim from the inbound envelope's `Final reply must set replyToMessageId:` line; omit or pass \"\" for ordinary messages." }));
const replyWithinMs = Type.Optional(Type.Integer({ minimum: REPLY_WITHIN_MIN_MS, maximum: REPLY_WITHIN_MAX_MS, description: "Reply timeout in ms when expectsReply is true (1min–24h, default 30min). Ignored when expectsReply is not true." }));
export const AgentCreateParameters = Type.Object({ name: id, forkId: Type.Optional(Type.String({ maxLength: 256, description: "Fork a historical Agent or Pi session by its full ID, including other sessions. Creates a new child identity with inherited history; never takes over the source. Omit or pass \"\" to skip." })), cwd: Type.Optional(optionalId), profile: Type.Optional(optionalId), model: Type.Optional(optionalId), thinking: optionalThinking, message: Type.Optional(Type.String({ description: "Initial task message; omit or pass \"\" to start idle." })), expectsReply, replyWithinMs });
export type AgentCreateParameters = Static<typeof AgentCreateParameters>;
export const AgentProfilesParameters = Type.Object({ name: Type.Optional(optionalId) });
export type AgentProfilesParameters = Static<typeof AgentProfilesParameters>;
/** Root-owned catalog query. Default lists chat models with usable auth, /model-style; all widens to the whole catalog. */
export const AgentModelsParameters = Type.Object({ provider: Type.Optional(Type.String({ maxLength: 256 })), query: Type.Optional(Type.String({ maxLength: 256, description: "Words to match against provider/id and display name — pass the user's own phrasing (\"sonnet 5.5\", \"swe 2\")." })), all: Type.Optional(Type.Boolean({ description: "Search every usable catalog entry instead of only the configured scope; scoped models stay flagged and ranked first." })), type: Type.Optional(Type.Union([Type.Literal("chat"), Type.Literal("classifier"), Type.Literal("image")])), detail: Type.Optional(Type.Boolean({ description: "Return full model definitions (reasoning, maxTokens, input modalities, limits, cost) instead of the compact picking view." })) });
export type AgentModelsParameters = Static<typeof AgentModelsParameters>;
export const AgentSendParameters = Type.Object({ agentId: id, text: id, delivery: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])), expectsReply, replyToMessageId, replyWithinMs });
export const AgentReadParameters = Type.Object({ agentId: id, types: Type.Optional(Type.Array(Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("agent_message"), Type.Literal("tool_call"), Type.Literal("tool_result"), Type.Literal("event")]))), ...pageQuery });
export const AgentListParameters = Type.Object({ recursive: Type.Optional(Type.Boolean()), states: Type.Optional(Type.Array(agentState)), excludeStates: Type.Optional(Type.Array(agentState)), ...pageQuery });
export const AgentIdParameters = Type.Object({ agentId: id });
/** detail returns the full record including the frozen profile prompt; the default view is bounded. */
export const AgentStatusParameters = Type.Object({ agentId: id, detail: Type.Optional(Type.Boolean()) });
/** Tool schema for changing a strict descendant's model and/or thinking level. CONFIG_EMPTY fires in execute when both fields normalize to omitted. */
export const AgentConfigParameters = Type.Object({ agentId: id, model: Type.Optional(optionalId), thinking: optionalThinking });
export type AgentConfigParameters = Static<typeof AgentConfigParameters>;
/** Root-only discovery of other root sessions on this machine; takes no arguments. */
export const AgentPeersParameters = Type.Object({});
export type AgentPeersParameters = Static<typeof AgentPeersParameters>;
export function parseModel(value: string): { provider: string; id: string } {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) throw new Error("PI_SUBAGENT_MODEL_INVALID: model must be provider/id");
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

/** Matches the placeholder values forced-schema models actually send: null, "", whitespace-only, or control-char-only strings. Deliberately does not match "none"/truncated IDs — those are fabrication attempts, not omission. */
function isOmissionSentinel(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string" && /^[\s\u0000-\u001f]*$/.test(value)) return true;
  return false;
}

/** Drop one key when its value is an omission sentinel; leave real values untouched. */
function dropIfOmitted(args: Record<string, unknown>, key: string): void {
  if (isOmissionSentinel(args[key])) delete args[key];
}

/** Optional keys per tool, derived from each Type.Object schema (properties minus required). */
const TOOL_SCHEMAS: Record<string, { required?: string[]; properties?: Record<string, unknown> }> = {
  agent_send: AgentSendParameters,
  agent_create: AgentCreateParameters,
  agent_config: AgentConfigParameters,
  agent_profiles: AgentProfilesParameters,
  agent_models: AgentModelsParameters,
  agent_peers: AgentPeersParameters,
  agent_read: AgentReadParameters,
  agent_list: AgentListParameters,
  agent_status: AgentStatusParameters,
  agent_interrupt: AgentIdParameters,
  agent_close: AgentIdParameters,
  agent_resume: AgentIdParameters,
};
const OPTIONAL_KEYS: Record<string, { optional: Set<string>; required: Set<string> }> = Object.fromEntries(
  Object.entries(TOOL_SCHEMAS).map(([name, schema]) => {
    const required = new Set(schema.required ?? []);
    const all = new Set(Object.keys(schema.properties ?? {}));
    const optional = new Set([...all].filter((key) => !required.has(key)));
    return [name, { optional, required }];
  }),
);

/**
 * Normalize optional args across all agent tools. Runs in `prepareArguments` (before schema
 * validation) and again in execute as a belt-and-suspenders for callers that skip the hook
 * (older pi versions, codemode). Only drops keys whose value is an explicit omission
 * sentinel; real values pass through unchanged so strict validation still catches them.
 * Unknown keys are stripped so a hallucinated field cannot leak into bridge frames.
 */
export function normalizeAgentArgs(tool: string, args: unknown): Record<string, unknown> {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return {};
  const next = { ...(args as Record<string, unknown>) };
  const { optional, required } = OPTIONAL_KEYS[tool] ?? { optional: new Set<string>(), required: new Set<string>() };
  for (const key of optional) dropIfOmitted(next, key);
  // Empty arrays are the same forced-placeholder pattern for list-typed fields.
  for (const key of ["types", "states", "excludeStates"] as const) {
    if (Array.isArray(next[key]) && next[key].length === 0) delete next[key];
  }
  // Strip any key the schema does not know about — extra keys would otherwise ride
  // through ...params into bridge frames that isBridgeMessage rejects.
  for (const key of Object.keys(next)) {
    if (!optional.has(key) && !required.has(key)) delete next[key];
  }
  return next;
}

/** Pre-validation hook: drop omission sentinels so the downstream schema only sees real values. */
export function prepareAgentArgs<T>(tool: string) {
  return (args: unknown): T => normalizeAgentArgs(tool, args) as T;
}

/**
 * Execute-time guard for expectsReply/replyWithinMs coupling. Must run after pi's
 * schema validation converts "true"/1 to true — doing this in prepareArguments would
 * see the raw string and wrongly drop a real replyWithinMs.
 */
export function dropReplyWithinMsWithoutExpectsReply(args: Record<string, unknown>): Record<string, unknown> {
  if (args.expectsReply !== true) {
    const { replyWithinMs: _ignored, ...rest } = args;
    return rest;
  }
  return args;
}
export interface AgentMessageMetadata {
  messageId: string;
  createdAt: string;
  expectsReply: boolean;
  replyWithinMs?: number;
  replyToMessageId?: string;
  /** Present only for a message from another root session; self-claimed, so it is labelled as such. */
  origin?: { name?: string; cwd?: string };
}
/** One inert line: control characters and newlines are removed and values are JSON-quoted, so a peer's name cannot forge envelope lines. */
function peerOriginLine(origin: { name?: string; cwd?: string }): string {
  const name = origin.name ? ` name=${JSON.stringify(boundedText(origin.name, 80, ""))}` : "";
  const cwd = origin.cwd ? ` cwd=${JSON.stringify(boundedText(origin.cwd, 200, ""))}` : "";
  return `origin: peer root (claimed)${name}${cwd}`;
}
export function agentMessageText(senderId: string, text: string, metadata?: AgentMessageMetadata): string {
  if (!metadata) return `[From Agent ${senderId}]\n${text}`;
  const envelope = [
    `[From Agent ${senderId}]`,
    "[Coordination]",
    `messageId: ${metadata.messageId}`,
    ...(metadata.origin ? [peerOriginLine(metadata.origin)] : []),
    `createdAt: ${metadata.createdAt}`,
    `expectsReply: ${metadata.expectsReply}`,
    ...(metadata.replyWithinMs === undefined ? [] : [`replyWithinMs: ${metadata.replyWithinMs}`]),
    ...(metadata.replyToMessageId === undefined ? [] : [`replyToMessageId: ${metadata.replyToMessageId}`]),
    ...(metadata.expectsReply ? [`Final reply must set replyToMessageId: ${metadata.messageId}`] : []),
  ];
  return `${envelope.join("\n")}\n\n${text}`;
}
/** Native session display name. The registry keeps the bare agent name; only Pi's session name is prefixed. */
export function childSessionName(agentName: string): string { return `subagent: ${agentName}`; }
export function agentIdentityText(agentId: string, parentAgentId: string | null, profileName?: string): string {
  const identity = `Your Agent ID: ${agentId}\nParent Agent ID: ${parentAgentId ?? "null"}`;
  return profileName ? `${identity}\nAgent Profile: ${profileName}` : identity;
}
export function textResult<T>(value: T): { content: [{ type: "text"; text: string }]; details: T } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
}
