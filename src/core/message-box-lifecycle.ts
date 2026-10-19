import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MessageBox } from "./message-box.ts";

/** Bind queue delivery to Pi's safe boundaries; both root and child sessions use this path. */
export function registerMessageBoxLifecycle(pi: ExtensionAPI, currentBox: () => MessageBox | undefined): void {
  const reconcile = (ctx: ExtensionContext): void => {
    const box = currentBox();
    if (!box?.hasUnconfirmed) return;
    // Context-only appends emit public session events, not extension message_end.
    // The active branch is the commit oracle, including a finally-flush after abort.
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom_message") box.confirmConsumed(entry);
    }
  };

  pi.on("before_agent_start", (event, ctx) => {
    reconcile(ctx);
    const box = currentBox();
    box?.beginRun(event.messageType === "custom" ? event.message : undefined);
    // Retained steering belongs before the first response to a resumed prompt.
    box?.deliverAtBoundary("steer");
  });
  pi.on("message_end", (event) => {
    if (event.message.role === "custom") currentBox()?.confirmConsumed(event.message);
  });
  pi.on("agent_start", (_event, ctx) => reconcile(ctx));
  pi.on("turn_start", (_event, ctx) => reconcile(ctx));
  pi.on("agent_end", (_event, ctx) => reconcile(ctx));
  pi.on("turn_end", (event, ctx) => {
    const box = currentBox();
    // An aborted tool can leave the assistant's stopReason as toolUse.
    if (event.outcome === "aborted" || ctx.signal?.aborted) { box?.pause(); return; }
    // Pi's error loop ignores turn_end continuation. Keep steer for the
    // agent_before_settle boundary after native retry/compaction handling.
    if (event.outcome === "error") return;
    if (box?.deliverAtBoundary("steer")) return { continue: true };
  });
  pi.on("agent_before_settle", (event, ctx) => {
    reconcile(ctx);
    const box = currentBox();
    if (event.outcome === "aborted" || ctx.signal?.aborted) { box?.pause(); return; }
    const steer = box?.deliverAtBoundary("steer");
    const followUp = box?.deliverAtBoundary("followUp");
    if (steer || followUp) return { continue: true };
  });
  pi.on("agent_settled", (event, ctx) => {
    reconcile(ctx);
    if (event.aborted) currentBox()?.pause();
    else currentBox()?.flush();
  });
}
