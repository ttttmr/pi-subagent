import { Type, type Static } from "typebox";
import { AGENT_STATES, DONE_WITHIN_MAX_MS, DONE_WITHIN_MIN_MS } from "./core/types.ts";

const id = Type.String({ minLength: 1 });
const pageQuery = { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })), page: Type.Optional(Type.Integer({ minimum: 1 })), order: Type.Optional(Type.Union([Type.Literal("newest"), Type.Literal("oldest")])) };
const agentState = Type.Union(AGENT_STATES.map((state) => Type.Literal(state)));
const doneWithinMs = Type.Optional(Type.Integer({ minimum: DONE_WITHIN_MIN_MS, maximum: DONE_WITHIN_MAX_MS, description: "Completion bound in ms for parent→descendant delegated work (1min–24h, default 30min). An overdue alert renews the sender→recipient watchdog for another bound until a reply arrives; a newer message on that edge replaces it. Child→parent reports do not arm a watchdog." }));
export const AgentCreateParameters = Type.Object({ name: id, cwd: Type.Optional(id), profile: Type.Optional(id), model: Type.Optional(id), thinking: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max")])), message: Type.Optional(id), doneWithinMs });
export type AgentCreateParameters = Static<typeof AgentCreateParameters>;
export const AgentProfilesParameters = Type.Object({ name: Type.Optional(id) });
export type AgentProfilesParameters = Static<typeof AgentProfilesParameters>;
export const AgentSendParameters = Type.Object({ agentId: id, text: id, delivery: Type.Optional(Type.Union([Type.Literal("steer"), Type.Literal("followUp")])), doneWithinMs });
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
export function agentMessageText(senderId: string, text: string): string { return `[From Agent ${senderId}]\n${text}`; }
/** Native session display name. The registry keeps the bare agent name; only Pi's session name is prefixed. */
export function childSessionName(agentName: string): string { return `subagent: ${agentName}`; }
export function agentIdentityText(agentId: string, parentAgentId: string | null, profileName?: string): string {
  const identity = `Your Agent ID: ${agentId}\nParent Agent ID: ${parentAgentId ?? "null"}`;
  return profileName ? `${identity}\nAgent Profile: ${profileName}` : identity;
}
export function textResult<T>(value: T): { content: [{ type: "text"; text: string }]; details: T } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: value };
}
