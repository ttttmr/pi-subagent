import { Type, type Static } from "typebox";
import { AGENT_STATES, REPLY_WITHIN_MAX_MS, REPLY_WITHIN_MIN_MS } from "./core/types.ts";

const id = Type.String({ minLength: 1 });
const pageQuery = { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), page: Type.Optional(Type.Integer({ minimum: 1 })), order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])) };
const agentState = Type.Union(AGENT_STATES.map((state) => Type.Literal(state)));
const expectsReply = Type.Optional(Type.Boolean({ description: "Request a correlated reply; omitted means an ordinary notification or progress report and creates no watchdog." }));
const replyToMessageId = Type.Optional(id);
const replyWithinMs = Type.Optional(Type.Integer({ minimum: REPLY_WITHIN_MIN_MS, maximum: REPLY_WITHIN_MAX_MS, description: "Reply timeout in ms when expectsReply is true (1min–24h, default 30min). Alerts renew this request watchdog until the correlated reply arrives." }));
export const AgentCreateParameters = Type.Object({ name: id, forkId: Type.Optional(Type.String({ minLength: 1, maxLength: 256, description: "Fork a historical Agent or Pi session by its full ID, including other sessions. Creates a new child identity with inherited history; never takes over the source." })), cwd: Type.Optional(id), profile: Type.Optional(id), model: Type.Optional(id), thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")])), message: Type.Optional(id), expectsReply, replyWithinMs });
export type AgentCreateParameters = Static<typeof AgentCreateParameters>;
export const AgentProfilesParameters = Type.Object({ name: Type.Optional(id) });
export type AgentProfilesParameters = Static<typeof AgentProfilesParameters>;
export const AgentSendParameters = Type.Object({ agentId: id, text: id, delivery: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])), expectsReply, replyToMessageId, replyWithinMs });
export const AgentReadParameters = Type.Object({ agentId: id, types: Type.Optional(Type.Array(Type.Union([Type.Literal("user"), Type.Literal("assistant"), Type.Literal("agent_message"), Type.Literal("tool_call"), Type.Literal("tool_result"), Type.Literal("event")]))), ...pageQuery });
export const AgentListParameters = Type.Object({ recursive: Type.Optional(Type.Boolean()), states: Type.Optional(Type.Array(agentState)), excludeStates: Type.Optional(Type.Array(agentState)), ...pageQuery });
export const AgentIdParameters = Type.Object({ agentId: id });
/** detail returns the full record including the frozen profile prompt; the default view is bounded. */
export const AgentStatusParameters = Type.Object({ agentId: id, detail: Type.Optional(Type.Boolean()) });
/** Tool schema for changing a strict descendant's model and/or thinking level. */
export const AgentConfigParameters = Type.Object({ agentId: id, model: Type.Optional(id), thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")])) }, { minProperties: 2 });
export type AgentConfigParameters = Static<typeof AgentConfigParameters>;
export function parseModel(value: string): { provider: string; id: string } {
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) throw new Error("PI_SUBAGENT_MODEL_INVALID: model must be provider/id");
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}
export interface AgentMessageMetadata {
  messageId: string;
  createdAt: string;
  expectsReply: boolean;
  replyWithinMs?: number;
  replyToMessageId?: string;
}
export function agentMessageText(senderId: string, text: string, metadata?: AgentMessageMetadata): string {
  if (!metadata) return `[From Agent ${senderId}]\n${text}`;
  const envelope = [
    `[From Agent ${senderId}]`,
    "[Coordination]",
    `messageId: ${metadata.messageId}`,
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
