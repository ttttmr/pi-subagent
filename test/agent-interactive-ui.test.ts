import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { readAgentHistory } from "../src/native/agent-history.ts";
import { AgentViewer } from "../src/ui/agent-viewer.ts";
import { AgentMessageBox } from "../src/ui/agent-message-box.ts";
import { AgentDetail } from "../src/ui/agent-detail.ts";
import { AgentTuiController } from "../src/ui/agent-tui.ts";
import { agentNativeToolComponent } from "../src/ui/agent-native-tool.ts";
import { agentDisplayText } from "../src/ui/agent-format.ts";

initTheme("dark", false);
const theme = { fg: (_role: string, text: string) => text, bg: (_role: string, text: string) => text, bold: (text: string) => text } as Theme;
const keys = new KeybindingsManager(TUI_KEYBINDINGS);
const tui = { terminal: { rows: 44 }, requestRender() {} } as TUI;
function mouse(type: "click" | "wheel", x: number, y: number, wheelDelta = 0): TuiMouseEvent {
  return { type, button: type === "click" ? "left" : "none", x, y, screenX: x, screenY: y, width: 100, height: 30, shift: false, alt: false, ctrl: false, wheelDelta };
}
function fixture(count = 9) {
  const port = new FakeNativeStatePort({ rootSessionId: "interactive-ui" });
  const state = new StateCore(port);
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/project", childSessionFile: "/missing/root.jsonl" });
  for (let n = 0; n < count; n++) state.createAgent({ agentId: `a${n}`, name: `Worker ${n}`, parentAgentId: "root", cwd: "/project", childSessionFile: `/missing/a${n}.jsonl` });
  return { state, port };
}
function plain(component: Component, width = 100): string[] {
  const lines = component.render(width);
  for (const line of lines) assert.ok(visibleWidth(line) <= width);
  return lines.map(agentDisplayText);
}

test("Self is a label: no details or state, but its own inbox is reachable through its badge", () => {
  const { state } = fixture(1);
  state.configureAgent("root", { model: { provider: "test", id: "self-model" }, thinkingLevel: "high" });
  state.acceptMessage({ fromAgentId: "a0", toAgentId: "root", text: "pending", expectsReply: true });
  const opened: string[] = [], queued: string[] = [];
  for (const compact of [true, false]) {
    const view = new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30,
      (id) => opened.push(id), () => {}, { compact, openMessages: (id) => queued.push(id) });
    const lines = plain(view);
    const y = lines.findIndex((line) => line.includes("Self"));
    // Still no model, state, watchdog or thinking on the Self row; only the inbox depth.
    assert.match(lines[y]!, /Self · ↓1\s*│$/);
    assert.doesNotMatch(lines[y]!, /self-model|idle|WD|high/);
    // Clicking the label or pressing Enter opens nothing; only the badge and `m` open the inbox.
    view.handleMouse(mouse("click", 6, y));
    view.handleInput("\r");
    assert.deepEqual(opened, []); assert.deepEqual(queued, []);
    view.handleMouse(mouse("click", lines[y]!.indexOf("↓") + 1, y));
    assert.deepEqual(queued.splice(0), ["root"]);
    view.handleInput("m");
    assert.deepEqual(queued.splice(0), ["root"]);
    view.handleMouse(mouse("click", 8, lines.findIndex((line) => line.includes("Worker 0"))));
    assert.equal(opened.pop(), "a0");
    view.dispose();
  }
});

test("clicked agents disappear after close and Esc returns from details without keeping them selected", () => {
  for (const compact of [true, false]) {
    const { state } = fixture(1);
    const queued: string[] = [];
    let detail: AgentDetail | undefined;
    const view = new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30,
      (id) => { detail = new AgentDetail(state, "root", id, theme, keys, () => {}, () => 30, () => {}); },
      () => {}, { compact, openMessages: (id) => queued.push(id) });
    try {
      const lines = plain(view);
      assert.match(lines.join("\n"), /Worker 0/);
      view.handleMouse(mouse("click", 8, lines.findIndex((line) => line.includes("Worker 0"))));
      assert.ok(detail);
      detail.handleInput("\x1b");
      state.markClosed("a0");
      const after = plain(view).join("\n");
      assert.doesNotMatch(after, /Worker 0/);
      if (compact) assert.equal(after, "", "the widget disappears when only Self remains");
      else assert.match(after, /›\s*· Self/);
      view.handleInput("m");
      assert.deepEqual(queued, ["root"], "actions use the visible selection after close");
    } finally { detail?.dispose(); view.dispose(); }
  }
});

test("a lone root shows its widget only while it has queued inbound mail, from a child or a peer", () => {
  const port = new FakeNativeStatePort({ rootSessionId: "lone-root" });
  const state = new StateCore(port);
  state.registerRoot({ agentId: "root", name: "Root", cwd: "/project", childSessionFile: "/missing/root.jsonl" });
  const queued: string[] = [];
  const compact = new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30, () => {}, () => {}, { compact: true, openMessages: (id) => queued.push(id) });
  assert.deepEqual(compact.render(100), [], "no relations and nothing pending: hidden, as before");
  state.acceptPeerInbound({ messageId: "p1", fromAgentId: "peer-x", fromRootSessionId: "peer-root-session-1", fromName: "Beta", toAgentId: "root", text: "hello from another root", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false });
  const lines = plain(compact);
  assert.ok(lines.length > 0, "visible with a pending peer message");
  assert.match(lines.find((line) => line.includes("Self"))!, /Self · ↓1/);
  compact.handleMouse(mouse("click", lines.find((line) => line.includes("Self"))!.indexOf("↓") + 1, lines.findIndex((line) => line.includes("Self"))));
  assert.deepEqual(queued, ["root"]);
  state.markMessageDelivery("p1", "delivered");
  assert.deepEqual(compact.render(100), [], "hidden again once the inbox is empty");
  compact.dispose();
});

test("the Message Box merges child and peer mail in one inbox and marks where each came from", () => {
  const { state } = fixture(1);
  state.acceptMessage({ fromAgentId: "a0", toAgentId: "root", text: "from my child" });
  state.acceptPeerInbound({ messageId: "p1", fromAgentId: "peer-x", fromRootSessionId: "peer-root-session-1", fromName: "Beta\nforged line", toAgentId: "root", text: "from another root", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false });
  const box = new AgentMessageBox(state, "root", "root", theme, keys, () => {}, () => 40, () => {});
  const text = plain(box).join("\n");
  assert.match(text, /From Worker 0/);
  assert.match(text, /From Beta forged line · peer/, "a peer is labelled as one and its name cannot break the line");
  assert.match(text, /from my child/); assert.match(text, /from another root/);
  box.dispose();
});

test("shared compact and expanded lists scroll without more and route row/badge clicks separately", () => {
  const { state, port } = fixture();
  state.acceptMessage({ fromAgentId: "root", toAgentId: "a8", text: "pending" });
  const opened: string[] = [], queued: string[] = [];
  const view = (compact: boolean) => new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30,
    (id) => opened.push(id), () => {}, { compact, openMessages: (id) => queued.push(id) });
  const small = view(true), large = view(false);
  const before = port.readEntries().length;
  assert.ok(plain(small).length <= 9);
  assert.doesNotMatch(plain(small).join("\n"), /more|Worker 8/);
  assert.match(plain(large).join("\n"), /Worker 8/);
  const result = small.handleMouse(mouse("wheel", 8, 3, 100));
  assert.deepEqual(result, { handled: true });
  let lines = plain(small);
  assert.match(lines.join("\n"), /Worker 8/);
  const y = lines.findIndex((line) => line.includes("Worker 8"));
  small.handleMouse(mouse("click", 9, y));
  assert.deepEqual(opened, ["a8"]);
  lines = plain(small);
  small.handleMouse(mouse("click", lines[y]!.indexOf("↓"), y));
  assert.deepEqual(queued, ["a8"]);
  // Background state updates must not snap the scrolled viewport back to Self.
  state.markStarted("a0", { observedAt: "now" });
  assert.match(plain(small).join("\n"), /Worker 8/);
  assert.equal(port.readEntries().length, before + 1);
  for (const width of [1, 12, 24, 60, 120]) { plain(small, width); plain(large, width); }
  small.dispose(); large.dispose();
});

test("message box shows only pending inbound, full bodies and delivery modes, and updates when read", () => {
  const { state, port } = fixture(2);
  const first = state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", delivery: "steer", text: "QUEUED_FIRST\n" + "line\n".repeat(50) + "QUEUED_LAST" });
  const second = state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", text: "FOLLOW_UP" });
  const delivered = state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", text: "ALREADY_READ" });
  state.markMessageDelivery(delivered.messageId, "delivered");
  state.acceptMessage({ fromAgentId: "a0", toAgentId: "root", text: "OUTBOUND" });
  let redraws = 0, closed = 0;
  const box = new AgentMessageBox(state, "root", "a0", theme, keys, () => redraws++, () => 25, () => closed++);
  const before = port.readEntries().length;
  assert.match(plain(box).join("\n"), /2 queued[\s\S]*steer[\s\S]*QUEUED_FIRST/);
  box.handleMouse(mouse("wheel", 3, 3, 1000));
  const bottom = plain(box).join("\n");
  assert.match(bottom, /QUEUED_LAST[\s\S]*followUp[\s\S]*FOLLOW_UP/);
  assert.doesNotMatch(bottom, /ALREADY_READ|OUTBOUND|lines hidden/);
  assert.equal(port.readEntries().length, before);
  state.markMessageDelivery(first.messageId, "delivered");
  state.markMessageDelivery(second.messageId, "dropped");
  assert.match(plain(box).join("\n"), /0 queued[\s\S]*No queued messages/);
  assert.equal(redraws, 3);
  for (const width of [1, 12, 25, 100]) plain(box, width);
  box.handleInput("\x1b"); box.close();
  assert.equal(closed, 1);
  state.markActivity("root", "tool"); assert.equal(redraws, 3);
});

test("message box uses Markdown cards with one delivery label and opt-in technical details", () => {
  const { state } = fixture(1);
  const message = state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", delivery: "steer", text: "## Queue heading\n\n**Important** body\n\n```ts\nconst answer = 42;\n```" });
  const backgrounds: string[] = [];
  const cardTheme = { ...theme, bg: (role: string, text: string) => { backgrounds.push(role); return text; } } as Theme;
  const box = new AgentMessageBox(state, "root", "a0", cardTheme, keys, () => {}, () => 60, () => {});
  let text = plain(box).join("\n");
  assert.match(text, /From Self · steer[\s\S]*Queue heading[\s\S]*Important body[\s\S]*const answer = 42;/);
  assert.equal(text.split("steer").length, 2);
  assert.doesNotMatch(text, /Delivery:|accepted|Message:|Time:|From:|To:|\*\*|## Queue/);
  assert.ok(backgrounds.length > 0 && backgrounds.every((role) => role === "customMessageBg"));
  box.handleInput("e"); text = plain(box).join("\n");
  assert.ok(text.includes(message.messageId)); assert.match(text, /Time:|From: root|To: a0/);
  assert.equal(text.split("steer").length, 2);
  box.handleInput("e"); assert.doesNotMatch(plain(box).join("\n"), /Message:/);
  for (const width of [1, 8, 12, 24, 80]) plain(box, width);
  assert.equal(state.getMessage(message.messageId)?.text, message.text);
  box.dispose();
});

test("message box keeps the visible message anchored when earlier queued messages are read", () => {
  const { state } = fixture(1);
  const earlier = state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", text: "Earlier message\n\n".repeat(10) });
  state.acceptMessage({ fromAgentId: "root", toAgentId: "a0", text: Array.from({ length: 30 }, (_, n) => `Current paragraph ${n}`).join("\n\n") });
  const box = new AgentMessageBox(state, "root", "a0", theme, keys, () => {}, () => 24, () => {});
  plain(box); box.handleInput("\x1b[1;5F");
  const before = plain(box).slice(2, -2);
  assert.match(before.join("\n"), /Current paragraph 29/);
  state.markMessageDelivery(earlier.messageId, "delivered");
  assert.deepEqual(plain(box).slice(2, -2), before);
  box.dispose();
});

test("detail embeds shared relations and routes queue clicks and nested agent navigation", () => {
  const { state } = fixture(2);
  state.acceptMessage({ fromAgentId: "a0", toAgentId: "root", text: "queued root message" });
  const opened: string[] = [], queued: string[] = [];
  const detail = new AgentDetail(state, "root", "root", theme, keys, () => {}, () => 44, () => {},
    { tui, openDetail: (id) => opened.push(id), openMessages: (id) => queued.push(id) });
  let lines = plain(detail);
  const inbound = lines.findIndex((line) => line.includes("Inbound:"));
  detail.handleMouse(mouse("click", 12, inbound)); assert.deepEqual(queued, ["root"]);
  const worker = lines.findIndex((line) => /└ Worker 0/.test(line));
  assert.ok(worker > inbound);
  detail.handleMouse(mouse("click", 14, worker)); assert.deepEqual(opened, ["a0"]);
  detail.handleInput("\t"); detail.handleInput("m"); assert.deepEqual(queued, ["root", "a0"]);
  detail.handleInput("\x1b"); // returns focus to the conversation, not closing details
  lines = plain(detail);
  assert.doesNotMatch(lines.join("\n"), /\[Agents\]/);
  detail.handleInput("\t"); detail.handleInput("m");
  assert.deepEqual(queued, ["root", "a0", "a0"], "returning focus must not dispose the embedded list");
  detail.dispose();
});

test("compact list hides standalone and closed-only trees, retains stopped and nested CJK agents", () => {
  const { state } = fixture(0);
  const make = (historical = false) => new AgentViewer(state, "root", historical, theme, keys, () => {}, () => 30, () => {}, () => {}, { compact: true });
  const view = make();
  assert.deepEqual(plain(view), []);
  state.createAgent({ agentId: "a", parentAgentId: "root", name: "检查中文", cwd: "/project", childSessionFile: "/missing/a" });
  state.markStopped("a", "normal");
  assert.match(plain(view).join("\n"), /检查中文 · stopped/);
  state.markClosed("a");
  assert.deepEqual(plain(view), []);
  const history = make(true);
  assert.match(plain(history).join("\n"), /historical[\s\S]*检查中文 · closed/);
  state.createAgent({ agentId: "c", parentAgentId: "root", name: "结构中文", cwd: "/project", childSessionFile: "/missing/c" });
  state.createAgent({ agentId: "b", parentAgentId: "c", name: "后代", cwd: "/project", childSessionFile: "/missing/b" });
  state.markClosed("c");
  assert.match(plain(view).join("\n"), /结构中文[\s\S]*后代/);
  for (const width of [1, 12, 20, 40, 120]) plain(view, width);
  const unregistered = new AgentViewer(state, "missing", false, theme, keys, () => {}, () => 30, () => {}, () => {}, { compact: true });
  assert.deepEqual(plain(unregistered), []);
  assert.equal(agentDisplayText("\x1b[31m恶意\x1b[0m\r标题\x07"), "恶意标题");
  view.dispose(); history.dispose(); unregistered.dispose();
});

test("shared list preserves queue colors and uses the rendered CJK cell position for clicks", () => {
  const { state } = fixture(0);
  state.createAgent({ agentId: "a", parentAgentId: "root", name: "检查中文", cwd: "/project", childSessionFile: "/missing/a" });
  state.markStarted("a", { observedAt: "now" }); state.markActivity("a", "tool");
  const message = state.acceptMessage({ fromAgentId: "root", toAgentId: "a", text: "pending" });
  const colors: [string, string][] = [], queued: string[] = [];
  const colored = { ...theme, fg: (role: string, text: string) => { colors.push([role, text]); return text; } } as Theme;
  const view = new AgentViewer(state, "root", false, colored, keys, () => {}, () => 30, () => {}, () => {}, { compact: true, openMessages: (id) => queued.push(id) });
  const lines = plain(view);
  assert.ok(colors.some(([role, text]) => role === "dim" && text.includes("↓1")));
  const y = lines.findIndex((line) => line.includes("检查中文"));
  view.handleMouse(mouse("click", visibleWidth(lines[y]!.split("↓")[0]!), y));
  assert.deepEqual(queued, ["a"]);
  state.markActivity("a", "idle"); colors.length = 0; plain(view);
  assert.ok(colors.some(([role, text]) => role === "warning" && text.includes("↓1")));
  state.markMessageDelivery(message.messageId, "delivered");
  assert.doesNotMatch(plain(view).join("\n"), /↓1/);
  view.dispose();
});

test("native tool cards reuse bash and coordination rendering, with recorded edit diffs only", () => {
  const context = { tui, cwd: "/missing", selfId: "root", agents: [{ agentId: "root", name: "Root" }, { agentId: "a0", name: "Worker" }] };
  const bash = agentNativeToolComponent({ type: "tool_call", entryId: "c", name: "bash", arguments: { command: "printf example" } },
    { type: "tool_result", entryId: "r", text: "BASH_OUTPUT" }, false, context);
  assert.match(plain(bash).join("\n"), /printf example[\s\S]*BASH_OUTPUT/);
  const send = agentNativeToolComponent({ type: "tool_call", entryId: "c", name: "agent_send", arguments: { agentId: "a0", text: "ONE_MESSAGE" } },
    { type: "tool_result", entryId: "r", text: "", details: { fromAgentId: "root", toAgentId: "a0", status: "accepted" } }, false, context);
  const text = plain(send).join("\n");
  assert.match(text, /Self → Worker[\s\S]*ONE_MESSAGE/); assert.equal(text.split("ONE_MESSAGE").length, 2);
  const edit = agentNativeToolComponent({ type: "tool_call", entryId: "c", name: "edit", arguments: { path: "/does/not/exist", edits: [{ oldText: "old", newText: "new" }] } },
    { type: "tool_result", entryId: "r", text: "Edited", details: { diff: "-1 OLD_RECORDED\n+1 NEW_RECORDED" } }, true, context);
  const diff = plain(edit).join("\n");
  assert.match(diff, /OLD_RECORDED[\s\S]*NEW_RECORDED/); assert.doesNotMatch(diff, /ENOENT/);
});

test("tool details opt-in stays bounded and redacted without changing agent_read default", () => {
  const { state, port } = fixture(0);
  port.entries.push({ type: "message", id: "tool-entry", message: { role: "toolResult", toolCallId: "t", toolName: "edit", content: [{ type: "text", text: "ok" }], details: { diff: "+1 recorded", token: "PRIVATE_TOKEN" } } });
  const options = { types: ["tool_result" as const] };
  const regular = readAgentHistory(state, "root", "root", options);
  assert.equal(regular.items[0]?.details, undefined);
  const ui = readAgentHistory(state, "root", "root", { ...options, includeToolDetails: true });
  assert.deepEqual(ui.items[0]?.details, { diff: "+1 recorded", token: "[redacted]" });
});

test("controller advertises and enables mouse interaction only in fullscreen mode", () => {
  const { state } = fixture(1);
  for (const mode of ["regular", "fullscreen"] as const) {
    let widget!: Component;
    let opened = 0;
    const host = { ...tui, mode } as TUI;
    const ctx = { mode: "tui", ui: {
      setWidget(_key: string, factory?: (tui: TUI, theme: Theme) => Component) { if (factory) widget = factory(host, theme); },
      custom() { opened++; return Promise.resolve(); },
    } } as unknown as ExtensionContext;
    const controller = new AgentTuiController({ registerCommand() {} } as unknown as ExtensionAPI);
    controller.attach(ctx, state, "root", false);
    const lines = plain(widget);
    if (mode === "regular") {
      assert.match(lines.join("\n"), /\/agents to view all/);
      assert.doesNotMatch(lines.join("\n"), /scroll|click|keyboard navigation/);
      assert.equal(widget.handleMouse?.(mouse("wheel", 5, 3, 1)), undefined);
    } else assert.match(lines.join("\n"), /scroll · click agent · click ↓N for messages/);
    widget.handleMouse?.(mouse("click", 8, lines.findIndex((line) => line.includes("Worker 0"))));
    assert.equal(opened, mode === "fullscreen" ? 1 : 0);
    controller.dispose();
  }
});

test("controller widget follows mode changes without rebuilding the component", () => {
  const { state } = fixture(8);
  let widget!: Component;
  let opened = 0;
  const host = { ...tui, mode: "regular" } as TUI;
  const ctx = { mode: "tui", ui: {
    setWidget(_key: string, factory?: (tui: TUI, theme: Theme) => Component) { if (factory) widget = factory(host, theme); },
    custom() { opened++; return Promise.resolve(); },
  } } as unknown as ExtensionContext;
  const controller = new AgentTuiController({ registerCommand() {} } as unknown as ExtensionAPI);
  controller.attach(ctx, state, "root", false);
  try {
    for (const mode of ["regular", "fullscreen", "regular", "fullscreen"] as const) {
      Object.assign(host, { mode }); widget.invalidate();
      const lines = plain(widget);
      assert.match(lines.join("\n"), mode === "regular" ? /\/agents to view all/ : /scroll · click agent/);
      const before = opened;
      widget.handleMouse?.(mouse("click", 8, lines.findIndex((line) => line.includes("Worker 0"))));
      assert.equal(opened - before, mode === "fullscreen" ? 1 : 0);
    }
  } finally { controller.dispose(); }
});

test("tree wheel only handles the visible list content including Self", () => {
  const { state } = fixture(10);
  const view = new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30, () => {}, () => {}, { compact: true });
  try {
    const lines = plain(view);
    for (const y of [0, 1, lines.length - 2, lines.length - 1]) {
      assert.equal(view.handleMouse(mouse("wheel", 8, y, 1)), undefined);
      assert.deepEqual(plain(view), lines);
    }
    const selfY = lines.findIndex((line) => line.includes("Self"));
    for (const x of [0, 1, 98, 99]) assert.equal(view.handleMouse(mouse("wheel", x, selfY, 1)), undefined);
    assert.deepEqual(view.handleMouse(mouse("wheel", 8, selfY, 1)), { handled: true });
    assert.doesNotMatch(plain(view).join("\n"), /Self/);
  } finally { view.dispose(); }
});

test("regular viewer and embedded relations keep keyboard navigation without mouse hints", () => {
  const { state } = fixture(1);
  for (const compact of [false, true]) {
    const opened: string[] = [], queued: string[] = [];
    const view = new AgentViewer(state, "root", false, theme, keys, () => {}, () => 30,
      (id) => opened.push(id), () => {}, { compact, scopeId: compact ? "root" : undefined, getTuiMode: () => "regular", openMessages: (id) => queued.push(id) });
    const text = plain(view).join("\n");
    assert.doesNotMatch(text, /scroll|click/);
    if (compact) assert.match(text, /Tab tree/);
    view.handleInput("\u001b[B"); view.handleInput("\r"); view.handleInput("m");
    assert.deepEqual(opened, ["a0"]); assert.deepEqual(queued, ["a0"]);
    view.dispose();
  }
});

test("controller opens details directly from widget and disposes nested overlays on session change", async () => {
  const { state } = fixture(2);
  let widget!: Component;
  const overlays: Component[] = [];
  const ctx = { mode: "tui", ui: {
    setWidget(_key: string, factory?: (tui: TUI, theme: Theme) => Component) { if (factory) widget = factory(tui, theme); },
    custom(factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: () => void) => Component) {
      return new Promise<void>((resolve) => {
        const view = factory(tui, theme, keys, () => { overlays.splice(overlays.indexOf(view), 1); resolve(); });
        overlays.push(view);
      });
    },
  } } as unknown as ExtensionContext;
  const controller = new AgentTuiController({ registerCommand() {} } as unknown as ExtensionAPI);
  controller.attach(ctx, state, "root", false);
  const lines = plain(widget);
  widget.handleMouse?.(mouse("click", 10, lines.findIndex((line) => line.includes("Worker 0"))));
  assert.equal(overlays.length, 1); assert.ok(overlays[0] instanceof AgentDetail);
  overlays[0]!.handleInput?.("m");
  assert.equal(overlays.length, 2); assert.ok(overlays[1] instanceof AgentMessageBox);
  controller.dispose();
  assert.equal(overlays.length, 0);
});
