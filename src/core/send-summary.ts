import { DEFAULT_REPLY_WITHIN_MS, type MessageDelivery, type MessageStatus, type ReadState, type RecipientSnapshot } from "./types.ts";

/** TUI hint threshold: one tool call lasting this long is shown as possibly stuck. */
export const SEND_STALL_HINT_MS = 10 * 60_000;

export interface SendSummaryInput {
  status: MessageStatus;
  readState?: ReadState;
  delivery?: MessageDelivery;
  expectsReply?: boolean;
  replyWithinMs?: number;
  recipient?: RecipientSnapshot;
  error?: string;
}

function durationText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m` : `${Math.floor(seconds / 3600)}h`;
}

/** TUI only: a recipient in one tool call this long is flagged as possibly stuck. */
export function recipientLooksStalled(recipient: RecipientSnapshot | undefined): boolean {
  return recipient?.state === "open" && recipient.activity === "tool" && (recipient.activityForMs ?? 0) >= SEND_STALL_HINT_MS;
}

/**
 * One plain statement of a send's outcome for the model: what happened and what the
 * recipient is doing. It states facts only; what to do about them lives in the skill.
 * The TUI renders its own human view from the structured fields.
 */
export function sendResultSummary(input: SendSummaryInput): string {
  const recipient = input.recipient;
  const doing = recipient
    ? `${recipient.activity === "tool" && recipient.toolName ? `running ${recipient.toolName}` : recipient.activity}${recipient.activityForMs === undefined ? "" : ` for ${durationText(recipient.activityForMs)}`}`
    : undefined;
  let outcome: string;
  if (input.status === "delivered" || input.readState === "read") outcome = "Read by the recipient.";
  else if (input.status === "failed") outcome = "Not delivered.";
  else if (input.status === "dropped") outcome = "Not delivered: the recipient ended before reading it.";
  else if (input.status === "unknown") outcome = "Delivery outcome unknown.";
  else if (input.readState === "queued") outcome = `Not read yet: the recipient is ${doing ?? "busy"}; ${input.delivery === "steer" ? "a steer is read at its next model/tool boundary" : "a followUp is read when its current turn ends"}.`;
  else outcome = `Not read yet: the recipient is ${doing ?? "idle"} and has not consumed it.`;
  const reply = input.expectsReply && input.status !== "failed" && input.status !== "dropped"
    ? ` Reply expected within ${durationText(input.replyWithinMs ?? DEFAULT_REPLY_WITHIN_MS)}.`
    : "";
  return outcome + reply;
}

/**
 * Model-visible send result: structured fields plus one summary sentence; details stay
 * structured for the TUI. `request` supplies the caller's own send options when the
 * result frame does not echo them (child bridge results).
 */
export function sendToolResult<T extends Omit<SendSummaryInput, "delivery" | "expectsReply" | "replyWithinMs">>(result: T, request: Pick<SendSummaryInput, "delivery" | "expectsReply" | "replyWithinMs"> = {}): { content: [{ type: "text"; text: string }]; details: T } {
  const summary = sendResultSummary({ ...request, ...result });
  return { content: [{ type: "text", text: JSON.stringify({ ...result, summary }) }], details: result };
}
