import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolExecutionComponent, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StateCore } from "../../src/core/state.ts";
import { FakeNativeStatePort } from "../../src/native/fake-state.ts";
import { AgentTuiController } from "../../src/ui/agent-tui.ts";
import { agentBatchPayload } from "../../src/core/message-batch.ts";
import { registerCoordinationMessageRenderers, agentToolRenderers } from "../../src/ui/agent-renderers.ts";
import { AgentSendParameters, textResult } from "../../src/tool-contract.ts";

/** Synthetic visual fixture only: real TUI, no model calls, runtimes or production state writes. */
export default function agentTuiPreview(pi: ExtensionAPI): void {
  const state = new StateCore(new FakeNativeStatePort({ rootSessionId: "preview" }));
  let openViewer: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
  const tui = new AgentTuiController(new Proxy(pi, { get(target, property) {
    if (property !== "registerCommand") return Reflect.get(target, property);
    return (name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) => { if (name === "agents") openViewer = command.handler; target.registerCommand(name, command); };
  } }));
  registerCoordinationMessageRenderers(pi);
  let timer: ReturnType<typeof setInterval> | undefined;
  let outputTimer: ReturnType<typeof setInterval> | undefined;
  let dir = join(process.cwd(), ".local", "tui-preview");
  pi.on("session_start", (_event, ctx) => {
    dir = join(ctx.cwd, ".local", "tui-preview"); mkdirSync(dir, { recursive: true });
    state.registerRoot({ name: "Root", agentId: "root_preview", cwd: "/project", childSessionFile: join(dir, "root.jsonl") });
    for (const [agentId, parentAgentId, name] of [["agent_abcd11", "root_preview", "实现"], ["agent_abcd12", "root_preview", "检查"], ["agent_repro", "agent_abcd12", "复现中文边界"], ["agent_archived", "root_preview", "归档旧任务"]] as const) {
      const path = join(dir, `${agentId}.jsonl`);
      // One agent gets a realistic mixed transcript so the native message components are visible.
      const transcript = agentId === "agent_abcd12"
        ? [
          { type: "message", id: "preview-u1", timestamp: "2026-01-01T00:00:00Z", message: { role: "user", content: [{ type: "text", text: "请检查恢复边界，**不要**修改文件。\n\n- 启动顺序\n- 错误传播" }] } },
          { type: "message", id: "preview-a1", timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "## 检查结论\n\n发现两处边界问题：\n\n```ts\nif (!owner) throw new StateError(\"FORK_READ_ONLY\");\n```" }, { type: "thinking", thinking: "PREVIEW_HIDDEN_REASONING" }] } },
          { type: "message", id: "preview-a2", timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "toolCall", id: "preview-tc1", name: "bash", arguments: { command: "ls -la /tmp | head -5" } }] } },
          { type: "message", id: "preview-t1", timestamp: "2026-01-01T00:00:00Z", message: { role: "toolResult", toolCallId: "preview-tc1", toolName: "bash", isError: false, content: [{ type: "text", text: "lrwxr-xr-x@ 1 root  wheel  11 May  1 03:33 /tmp -> private/tmp" }] } },
          ...Array.from({ length: 40 }, (_, index) => ({ type: "message", id: `preview-${index}`, timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: `可见对话 ${index + 1}：核对恢复行为与中文宽度。` }, { type: "thinking", thinking: "PREVIEW_HIDDEN_REASONING" }] } })),
        ]
        : Array.from({ length: 45 }, (_, index) => ({ type: "message", id: `preview-${index}`, timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: `可见对话 ${index + 1}：核对恢复行为与中文宽度。` }, { type: "thinking", thinking: "PREVIEW_HIDDEN_REASONING" }] } }));
      writeFileSync(path, transcript.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
      state.createAgent({ agentId, parentAgentId, name, cwd: "/project", childSessionFile: path, model: { provider: "preview", id: "no-model-called" }, thinkingLevel: "high" });
      state.markStarted(agentId!, { observedAt: "2026-01-01T00:00:00Z" });
    }
    state.markActivity("agent_abcd11", "tool", undefined, "bash");
    state.markActivity("agent_abcd12", "generating");
    state.appendPublicText("agent_abcd12", "正在核对恢复边界");
    state.markStopped("agent_repro", "parent_exit"); state.markClosed("agent_archived");
    const message = state.acceptMessage({ fromAgentId: "agent_abcd12", toAgentId: "root_preview", text: "发现两处边界问题。\n1. 恢复不得唤醒历史子树。\n2. 空闲不代表任务成功。" });
    state.markMessageDelivery(message.messageId, "delivered");
    tui.attach(ctx, state, "root_preview", process.env.PI_SUBAGENT_PREVIEW_FORK === "1");
    ctx.ui.notify("合成 TUI 验收数据，无模型调用。/agents 查看；/preview_message 来信；/preview_tick 后台更新。", "info");
  });
  pi.registerTool({ ...agentToolRenderers("agent_send"), name: "preview_agent_send", label: "Preview agent_send", description: "Synthetic visual renderer only", parameters: AgentSendParameters, execute: async (_id, params) => textResult({ fromAgentId: "root_preview", toAgentId: params.agentId, text: params.text, delivery: "followUp", status: "accepted" }) });
  pi.registerCommand("preview_interactive", { description: "Populate a scrollable tree and pending inbound messages", handler: async () => {
    for (let index = 0; index < 9; index++) {
      const agentId = `preview_worker_${index}`;
      if (!state.getAgent(agentId)) state.createAgent({ agentId, parentAgentId: "root_preview", name: `Worker ${index}`, cwd: "/project", childSessionFile: join(dir, `${agentId}.jsonl`) });
    }
    state.acceptMessage({ fromAgentId: "root_preview", toAgentId: "agent_abcd12", text: "## QUEUED_PREVIEW\n\n请核对 **消息正文**，不要修改文件。\n\n" + "消息正文可以滚动查看。\n".repeat(30) + "QUEUE_END", delivery: "steer", expectsReply: true, replyWithinMs: 120_000 });
    state.acceptMessage({ fromAgentId: "root_preview", toAgentId: "agent_abcd12", text: "前一条完成后，核对下面的命令：\n\n```sh\nnpm run typecheck\n```", delivery: "followUp" });
    state.acceptMessage({ fromAgentId: "root_preview", toAgentId: "preview_worker_8", text: "LAST_WORKER_QUEUE", delivery: "followUp" });
  } });
  pi.registerCommand("preview_parent", { description: "Show synthetic parent plus Self plus child", handler: async (_args, ctx) => {
    tui.attach(ctx, state, "agent_abcd12", false);
  } });
  pi.registerCommand("preview_reload_labels", { description: "Preview history rendered before registry restoration", handler: async (_args, ctx) => {
    await ctx.ui.custom<void>((ui, theme, keys, done) => {
      let restored = false;
      const identity = () => ({ selfId: restored ? "root_preview" : "", agents: restored ? state.getAgents() : [] });
      const send = new ToolExecutionComponent("agent_send", "preview-reload", { agentId: "agent_abcd12", text: "Persisted message" }, {}, agentToolRenderers("agent_send", identity), ui, ctx.cwd);
      send.updateResult({ ...textResult({ fromAgentId: "root_preview", toAgentId: "agent_abcd12", text: "Persisted message", status: "accepted" }), isError: false });
      return { invalidate() {}, render(width) { return [theme.fg("dim", "Synthetic reload ordering · Enter restore registry · Esc close"), ...send.render(width)]; }, handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) done();
        else if (keys.matches(data, "tui.select.confirm")) { restored = true; ui.requestRender(); }
      } };
    }, { overlay: true, overlayOptions: { width: "96%", maxHeight: "95%" } });
  } });
  pi.registerCommand("preview_tools", { description: "Preview native tool shells without a model call", handler: async (_args, ctx) => {
    await ctx.ui.custom<void>((ui, theme, keys, done) => {
      const identity = () => ({ selfId: "root_preview", agents: state.getAgents() });
      const args = { agentId: "agent_abcd12", text: "请检查恢复边界。" };
      const send = new ToolExecutionComponent("agent_send", "preview-send", args, {}, agentToolRenderers("agent_send", identity), ui, ctx.cwd);
      const status = new ToolExecutionComponent("agent_status", "preview-status", args, {}, agentToolRenderers("agent_status", identity), ui, ctx.cwd);
      const create = new ToolExecutionComponent("agent_create", "preview-create", { name: "检查" }, {}, agentToolRenderers("agent_create", identity), ui, ctx.cwd);
      create.updateResult({ ...textResult({ agent: state.getAgent("agent_abcd12"), message: { fromAgentId: "root_preview", toAgentId: "agent_abcd12", text: "请检查恢复边界。", status: "accepted" } }), isError: false });
      let expanded = false, finished = false;
      return { invalidate() {}, render(width) { return [theme.fg("dim", "Synthetic native tool shells · Enter receipt · e expand · Esc close"), ...create.render(width), ...send.render(width), ...status.render(width)]; }, handleInput(data) {
        if (keys.matches(data, "tui.select.cancel")) done();
        else if (data === "e") { expanded = !expanded; send.setExpanded(expanded); status.setExpanded(expanded); ui.requestRender(); }
        else if (!finished && keys.matches(data, "tui.select.confirm")) {
          finished = true;
          send.updateResult({ ...textResult({ fromAgentId: "root_preview", toAgentId: args.agentId, text: args.text, status: "accepted", delivery: "followUp" }), isError: false });
          status.updateResult({ ...textResult(state.getAgent(args.agentId)), isError: false }); ui.requestRender();
        }
      } };
    }, { overlay: true, overlayOptions: { width: "96%", maxHeight: "95%" } });
  } });
  pi.registerCommand("preview_batch", { description: "Display a synthetic batch without a model call", handler: async () => {
    pi.sendMessage(agentBatchPayload([
      { customType: "pi-subagent-message", content: "[From Agent agent_abcd11]\nFIRST_BATCH_BODY：实现报告。", display: true, details: { messageId: "preview-one", fromAgentId: "agent_abcd11", fromAgentName: "实现", toAgentId: "root_preview", delivery: "followUp" } },
      { customType: "pi-subagent-message", content: "[From Agent agent_abcd12]\nSECOND_BATCH_BODY：检查报告。", display: true, details: { messageId: "preview-two", fromAgentId: "agent_abcd12", fromAgentName: "检查", toAgentId: "root_preview", delivery: "followUp" } },
    ]), { triggerTurn: false }); // Display-only fixture; production envelopes always trigger native consumption.
  } });
  pi.registerCommand("preview_message", { description: "Render a synthetic visible agent arrival", handler: async () => {
    pi.sendMessage({ customType: "pi-subagent-message", content: "[From Agent agent_abcd12]\n" + "发现两处边界问题，需要确认恢复时的行为。\n".repeat(12), display: true, details: { fromAgentId: "agent_abcd12", fromAgentName: "检查", toAgentId: "root_preview", toAgentName: "Root", delivery: "followUp" } }, { triggerTurn: false });
  } });
  pi.registerCommand("preview_theme", { description: "Switch preview theme in memory only", handler: async (args, ctx) => {
    const theme = ctx.ui.getTheme(args.trim() || "light");
    if (theme) ctx.ui.setTheme(theme);
  } });
  pi.registerCommand("preview_draft", { description: "Open viewer over an existing editor draft", handler: async (_args, ctx) => {
    ctx.ui.setEditorText("保留草稿 draft-not-sent");
    await openViewer?.("", ctx);
  } });
  pi.registerCommand("preview_tick", { description: "Toggle synthetic background activity", handler: async () => {
    if (timer) { clearInterval(timer); timer = undefined; return; }
    let count = 0;
    timer = setInterval(() => { state.markActivity("agent_abcd11", ++count % 2 ? "generating" : "tool"); }, 1500);
  } });
  pi.registerCommand("preview_output", { description: "Toggle synthetic dialog output for a working child", handler: async () => {
    if (outputTimer) { clearInterval(outputTimer); outputTimer = undefined; return; }
    let count = 45;
    outputTimer = setInterval(() => {
      count += 1;
      state.markActivity("agent_abcd11", "generating");
      appendFileSync(join(dir, "agent_abcd11.jsonl"), JSON.stringify({ type: "message", id: `preview-live-${count}`, timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: `新增输出 ${count}：自动刷新可见。` }] } }) + "\n");
    }, 1500);
  } });
  pi.on("session_shutdown", () => { clearInterval(timer); clearInterval(outputTimer); tui.dispose(); });
}
