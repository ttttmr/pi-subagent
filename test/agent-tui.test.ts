import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CustomMessageComponent, ToolExecutionComponent, initTheme, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { agentDisplayText, agentLabels, agentStateLabel, agentShortIds, agentWidgetLines, agentWidgetCardLines } from "../src/ui/agent-format.ts";
import { agentToolRenderers, registerAgentMessageRenderer, registerCoordinationMessageRenderers, registerDeliveryReceiptRenderer, registerTurnErrorRenderer } from "../src/ui/agent-renderers.ts";
import { agentMessageLines } from "../src/ui/agent-messages.ts";
import { AgentViewer } from "../src/ui/agent-viewer.ts";
import { AgentTuiController } from "../src/ui/agent-tui.ts";

initTheme("dark", false);
const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text } as Theme;
function fixture() {
  const port = new FakeNativeStatePort({ rootSessionId: "test" });
  const state = new StateCore(port);
  state.registerRoot({ agentId: "root_test", name: "Root", cwd: "/project", childSessionFile: "/missing/root.jsonl" });
  const child = (id: string, parentAgentId = "root_test", name = "检查中文") => state.createAgent({ agentId: id, name, parentAgentId, cwd: "/project", childSessionFile: `/missing/${id}.jsonl` });
  return { state, port, child };
}
function assertWidth(lines: string[], width: number) { for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`); }

test("state observers see committed creation, activity and deduplicated receipts; failures and disposal are isolated", () => {
  const { state, port, child } = fixture();
  let updates = 0;
  const committedSnapshots: boolean[] = [];
  const unsubscribe = state.subscribe(() => { updates++; committedSnapshots.push(Boolean(state.getAgent("a"))); });
  state.subscribe(() => { throw new Error("UI observer failure"); });
  child("a"); child("b", "a"); state.markStarted("a", { observedAt: "now" }); state.markActivity("a", "tool");
  const message = state.acceptMessage({ fromAgentId: "a", toAgentId: "root_test", text: "hello" });
  state.markMessageDelivery(message.messageId, "delivered");
  assert.equal(updates, 6); assert.ok(committedSnapshots.every(Boolean)); assert.equal(state.getMessages().length, 1);
  assert.equal(state.getMessages()[0]?.status, "delivered");
  unsubscribe(); state.markActivity("a", "idle"); assert.equal(updates, 6);
  const before = port.readEntries().length;
  assert.throws(() => child("a"), /DUPLICATE_AGENT/);
  assert.equal(port.readEntries().length, before);
  let failedWriteUpdates = 0; state.subscribe(() => failedWriteUpdates++);
  port.setPersistenceReady(false);
  assert.throws(() => state.markActivity("a", "tool"), /PERSISTENCE_UNAVAILABLE/);
  assert.equal(failedWriteUpdates, 0); assert.equal(state.getAgent("a")?.activity, "idle");
});

test("short IDs disambiguate same-name agents including prefix collisions", () => {
  const ids = ["agent_abcd11", "agent_abcd12", "root_abcd11", "agent_abcd"];
  const shorts = agentShortIds(ids.map((agentId) => ({ agentId })));
  assert.equal(new Set(shorts.values()).size, ids.length);
});

test("minimal labels anchor Self and disambiguate only duplicate names", () => {
  const labels = agentLabels([{ agentId: "root_id", name: "Private root" }, { agentId: "a", name: "Review" }, { agentId: "b", name: "Review" }, { agentId: "c", name: "Implement" }], "root_id");
  assert.equal(labels.get("root_id"), "Self"); assert.equal(labels.get("c"), "Implement");
  assert.equal(labels.get("a"), "Review a"); assert.equal(labels.get("b"), "Review b");
  assert.equal(agentStateLabel("open", "tool"), "tool"); assert.equal(agentStateLabel("closed", "idle"), "closed");
});

test("widget shows parent, Self and direct children only", () => {
  const { state, child } = fixture();
  child("self", "root_test", "Hidden self"); child("sibling", "root_test", "Hidden sibling");
  child("child", "self", "Review"); state.markStarted("child", { observedAt: "now" }); child("grandchild", "child", "Hidden grandchild");
  const lines = agentWidgetLines(state.getAgents(), "self", false, 100);
  assert.deepEqual(lines, ["Root (parent) · idle", "└─ Self", "   └─ Review · idle"]);
  assert.doesNotMatch(lines.join("\n"), /Hidden|accepted|\/agents|root_test/);
  for (const activity of ["idle", "generating", "tool", "compacting", "retrying", "unknown"] as const) {
    state.markActivity("child", activity);
    for (const width of [30, 60, 120]) {
      const rendered = agentWidgetLines(state.getAgents(), "self", false, width);
      assert.equal(rendered[1], "└─ Self");
      assert.equal(rendered[2], `   └─ Review · ${activity}`);
    }
  }
});

test("tool calls share one receipt and freeze identity across later state changes", () => {
  let name = "Review";
  const renderer = agentToolRenderers("agent_send", () => ({ selfId: "root_id", agents: [{ agentId: "root_id", name: "Private root" }, { agentId: "child_id", name }] }));
  const state = {};
  const call = renderer.renderCall({ agentId: "child_id", text: "Original body" }, theme, { expanded: false, state });
  assert.match(call.render(80).join("\n"), /Self → Review\s+sending/);
  const result = renderer.renderResult({ content: [], details: { fromAgentId: "root_id", toAgentId: "child_id", text: "Original body", status: "accepted", delivery: "followUp" } }, { expanded: false, isPartial: false }, theme, { state });
  name = "Changed";
  const text = [...call.render(80), ...result.render(80)].join("\n");
  assert.match(text, /Self → Review\s+accepted/); assert.equal(text.split("Original body").length, 2);
  assert.doesNotMatch(text, /Private root|root_id|child_id|Changed|followUp/); assert.deepEqual(result.render(80), []);
});

test("create receipts resolve duplicate names and omit redundant initial-message direction", () => {
  const renderer = agentToolRenderers("agent_create", () => ({ selfId: "root", agents: [{ agentId: "a", name: "Review" }] })), state = {};
  const call = renderer.renderCall({ name: "Review" }, theme, { state });
  renderer.renderResult({ content: [], details: { agent: { agentId: "b", name: "Review", state: "open", activity: "idle", model: { provider: "openai-codex", id: "gpt-5.6-luna" }, thinkingLevel: "high" }, message: { fromAgentId: "root", toAgentId: "b", text: "Initial body", status: "accepted" } } }, { expanded: false, isPartial: false }, theme, { state });
  const text = call.render(80).join("\n");
  assert.match(text, /Create Review b · idle · accepted/); assert.doesNotMatch(text, /Initial message|root|Self|→/);
  assert.equal(text.split("Initial body").length, 2);
  assert.equal(call.render(100)[1], "Model: openai-codex/gpt-5.6-luna · Thinking: high");
});

test("reload tool history resolves names after session_start without rewriting receipts", () => {
  let current = { selfId: "", agents: [] as { agentId: string; name: string }[] };
  const renderer = agentToolRenderers("agent_send", () => current);
  const host = new ToolExecutionComponent("agent_send", "reload-test", { agentId: "a", text: "Persisted body" }, {}, renderer, { requestRender() {} } as unknown as TUI, "/project");
  host.updateResult({ content: [], details: { fromAgentId: "root_reload", toAgentId: "a", text: "Persisted body", status: "accepted" }, isError: false });
  host.render(100); // Pi rebuilds chat before emitting session_start on reload.
  current = { selfId: "root_reload", agents: [{ agentId: "root_reload", name: "Root" }, { agentId: "a", name: "Review" }] };
  const text = agentDisplayText(host.render(100).join("\n"));
  assert.match(text, /Self → Review\s+accepted/); assert.doesNotMatch(text, /root_reload/);
  current.agents[1]!.name = "Later rename";
  assert.equal(agentDisplayText(host.render(100).join("\n")), text);
});

test("native tool host replaces progress with one receipt and expands technical details", () => {
  const renderer = agentToolRenderers("agent_send", () => ({ selfId: "root", agents: [{ agentId: "root", name: "Private root" }, { agentId: "a", name: "Review" }] }));
  const host = new ToolExecutionComponent("agent_send", "native-test", { agentId: "a", text: "One body" }, {}, renderer, { requestRender() {} } as unknown as TUI, "/project");
  assert.match(agentDisplayText(host.render(80).join("\n")), /sending/);
  host.updateResult({ content: [], details: { fromAgentId: "root", toAgentId: "a", text: "One body", status: "accepted" }, isError: false });
  const text = agentDisplayText(host.render(80).join("\n"));
  assert.match(text, /Self → Review\s+accepted/); assert.doesNotMatch(text, /sending|Private root/);
  assert.equal(text.split("One body").length, 2);
  host.setExpanded(true); assert.match(agentDisplayText(host.render(80).join("\n")), /From: root/);
});

test("shared message failure reasons survive collapsed bodies and unknown is not called failed", () => {
  const labels = new Map([["a", "Review"], ["r", "Self"]]);
  for (const status of ["failed", "unknown"]) {
    const message = { fromAgentId: "a", toAgentId: "r", text: "Long body\n".repeat(40), status, error: "Connection lost", delivery: "followUp", createdAt: "PRIVATE_TIME" };
    const text = agentMessageLines(message, labels, false, 80).join("\n");
    assert.match(text, /lines hidden[\s\S]*Connection lost/); assert.doesNotMatch(text, /PRIVATE_TIME|followUp/);
    if (status === "unknown") assert.doesNotMatch(text, /failed/);
    assert.match(agentMessageLines(message, labels, true, 80).join("\n"), /PRIVATE_TIME/);
  }
});

test("operation templates use progress verbs and observed states, not a generic receipt", () => {
  const agent = { agentId: "a", name: "Review", state: "open", activity: "tool" };
  const cases = [
    ["create", "creating", { agent: { ...agent, activity: "idle" } }, "idle"],
    ["status", "checking", agent, "tool"],
    ["interrupt", "interrupting", { agent, accepted: true }, "accepted"],
    ["close", "closing", { agents: [{ ...agent, state: "closed" }] }, "closed"],
    ["resume", "resuming", { ...agent, activity: "idle" }, "idle"],
    ["read", "reading", { agentId: "a", name: "Review", items: [{ type: "assistant", text: "Visible reply" }] }, "Visible reply"],
    ["list", "loading", { self: agent, agents: [] }, "Self"],
  ] as const;
  for (const [action, progress, details, expected] of cases) {
    const renderer = agentToolRenderers(`agent_${action}`, () => ({ selfId: "root", agents: [{ agentId: "a", name: "Review" }] })), state = {};
    const call = renderer.renderCall({ agentId: "a", name: "Review" }, theme, { state });
    assert.match(call.render(80).join("\n"), new RegExp(progress));
    const result = renderer.renderResult({ content: [], details }, { expanded: false, isPartial: false }, theme, { state });
    const text = [...call.render(80), ...result.render(80)].join("\n");
    assert.match(text, new RegExp(expected)); assert.doesNotMatch(text, /Agent · snapshot|Parent: none|open \/|Config:/);
    if (["create", "status", "interrupt", "close", "resume"].includes(action)) assert.equal(call.render(80).length, 1);
  }
});

test("list template reports include and exclude state filters", () => {
  const renderer = agentToolRenderers("agent_list", () => ({ selfId: "r", agents: [{ agentId: "r", name: "Root" }] }));
  const details = { self: { agentId: "r", name: "Root", state: "open", activity: "idle" }, agents: [{ agentId: "a", name: "Worker", state: "stopped", activity: "idle" }] };
  const render = (args: Record<string, unknown>) => {
    const context = { state: {} as Record<string, unknown> };
    const call = renderer.renderCall(args, theme, context);
    renderer.renderResult({ content: [], details }, { expanded: false, isPartial: false }, theme, context);
    return call.render(100).join("\n");
  };
  const both = render({ states: ["open"], excludeStates: ["closed"] });
  assert.match(both, /Self\n└─ Worker · stopped/); assert.match(both, /filter · open · not closed/);
  assert.match(render({ excludeStates: ["stopped", "closed"] }), /filter · not stopped, closed/);
  assert.doesNotMatch(render({}), /filter/);
});

test("widget colors only Self and status text according to execution semantics", () => {
  const { state, child } = fixture(); child("a", "root_test", "Review");
  const colors: [string, string][] = [];
  const coloredTheme = { fg: (role: string, text: string) => { colors.push([role, text]); return text; } } as Theme;
  for (const [lifecycle, activity, role] of [
    ["starting", "idle", "accent"], ["closing", "idle", "accent"],
    ["open", "generating", "accent"], ["open", "tool", "accent"], ["open", "compacting", "accent"],
    ["open", "idle", "muted"], ["open", "retrying", "warning"], ["open", "unknown", "warning"],
    ["stopped", "idle", "warning"], ["unknown", "unknown", "warning"],
  ] as const) {
    colors.length = 0;
    const agents = state.getAgents().map((agent) => agent.agentId === "a" ? { ...agent, state: lifecycle, activity } : agent);
    const status = agentStateLabel(lifecycle, activity);
    assert.deepEqual(agentWidgetLines(agents, "root_test", false, 80, coloredTheme), ["Self", `└─ Review · ${status}`]);
    assert.deepEqual(colors, [["accent", "Self"], [role, status]]);
  }
  // Closed children are hidden, so the closed color is asserted on the parent row instead.
  colors.length = 0;
  const closed = state.getAgents().map((agent) => agent.agentId === "root_test" ? { ...agent, state: "closed" as const, activity: "idle" as const } : agent);
  assert.deepEqual(agentWidgetLines(closed, "a", false, 80, coloredTheme), ["Root (parent) · closed", "└─ Self"]);
  assert.deepEqual(colors, [["accent", "Self"], ["dim", "closed"]]);
});

test("widget stays bounded for CJK, large trees, hidden closed versus shown stopped and unpersisted states", () => {
  const { state, child } = fixture();
  child("a"); child("b", "a", "Retired grandchild"); child("c", "root_test", "Retired worker");
  state.markStopped("a", "parent_exit"); state.markClosed("c");
  for (const width of [1, 20, 40, 80, 120]) {
    const lines = agentWidgetLines(state.getAgents(), "root_test", false, width);
    assertWidth(lines, width); assert.ok(lines.length <= 4);
  }
  const text = agentWidgetLines(state.getAgents(), "root_test", false, 120).join("\n");
  assert.match(text, /^Self\n/); assert.doesNotMatch(text, /Root|total|children|\/agents/); assert.match(text, /stopped/);
  assert.doesNotMatch(text, /closed|success|completed/);
  assert.deepEqual(agentWidgetLines(state.getAgents(), "root_test", false, 120), ["Self", "└─ 检查中文 · stopped"]);
  child("d"); child("e"); child("f"); child("g"); child("h"); assert.match(agentWidgetLines(state.getAgents(), "root_test", true, 120).join("\n"), /historical[\s\S]*\+ 1 more/);
  assert.deepEqual(agentWidgetLines([], "root_test", false, 80), []);
  assert.equal(agentDisplayText("\x1b[31m恶意\x1b[0m\r标题\x07"), "恶意标题");
});

test("widget prioritizes active direct children, newest first, with five rows and bounded overflow", () => {
  const { state, child } = fixture();
  child("self"); child("sibling");
  for (let n = 0; n < 9; n++) child(`child${n}`, "self", `Worker ${n}`);
  child("grandchild", "child0", "Hidden grandchild");
  const agents = state.getAgents().map((agent) => {
    if (agent.parentAgentId !== "self") return agent;
    const n = Number(agent.agentId.slice(5));
    return { ...agent, createdAt: `2026-01-01T00:00:0${n}.000Z`, state: "open" as const, activity: n < 3 ? "tool" as const : "idle" as const };
  });
  const before = structuredClone(agents);
  const lines = agentWidgetLines(agents, "self", false, 100);
  assert.equal(lines.length, 8);
  assert.deepEqual(lines.slice(2), ["   ├─ Worker 2 · tool", "   ├─ Worker 1 · tool", "   ├─ Worker 0 · tool", "   ├─ Worker 8 · idle", "   ├─ Worker 7 · idle", "   └─ + 4 more"]);
  assert.deepEqual(agents, before);
  for (const width of [20, 40, 120]) { const rows = agentWidgetLines(agents, "self", false, width); assert.equal(rows.length, 8); assertWidth(rows, width); }
  for (const [lifecycle, activity, expectedFirst] of [
    ["starting", "idle", true], ["closing", "idle", true],
    ["open", "generating", true], ["open", "compacting", true], ["open", "retrying", true],
    ["open", "idle", false], ["open", "unknown", false], ["stopped", "idle", false], ["closed", "idle", false], ["unknown", "unknown", false],
  ] as const) {
    const changed = agents.map((agent) => agent.agentId === "child8" ? { ...agent, state: lifecycle, activity } : agent);
    assert.equal(agentWidgetLines(changed, "self", false, 100)[2]!.includes("Worker 8"), expectedFirst);
  }
  const five = agents.filter((agent) => !["child5", "child6", "child7", "child8"].includes(agent.agentId));
  assert.equal(agentWidgetLines(five, "self", false, 100).length, 7);
  assert.doesNotMatch(agentWidgetLines(five, "self", false, 100).join("\n"), /…/);
});

test("live widget card is framed, bounded and hidden without relationships", () => {
  const { state, child } = fixture();
  assert.deepEqual(agentWidgetCardLines(state.getAgents(), "root_test", false, 80, theme), []);
  child("self");
  for (let n = 0; n < 8; n++) child(`child${n}`, "self");
  for (const width of [12, 20, 40, 120]) {
    const lines = agentWidgetCardLines(state.getAgents(), "self", false, width, theme);
    assert.equal(lines.length, 10); assertWidth(lines, width);
    assert.match(lines[0]!, /^┌ Agents /); assert.match(lines.at(-1)!, /^└─/);
    for (const line of lines) assert.equal(visibleWidth(line), width);
    if (width >= 40) assert.match(lines.join("\n"), /\+ 3 more/);
  }
  assertWidth(agentWidgetCardLines(state.getAgents(), "self", false, 1, theme), 1);
});

test("widget hides unregistered and standalone agents, but shows either relationship", () => {
  const { state, port, child } = fixture();
  for (const historical of [false, true]) {
    assert.deepEqual(agentWidgetLines([], "root_test", historical, 80), []);
    assert.deepEqual(agentWidgetLines(state.getAgents(), "root_test", historical, 80), []);
  }
  port.setPersistenceReady(false);
  assert.deepEqual(agentWidgetLines(state.getAgents(), "root_test", false, 80), []);
  port.setPersistenceReady(true);
  child("a", "root_test", "Worker");
  assert.match(agentWidgetLines(state.getAgents(), "root_test", false, 100).join("\n"), /Self\n└─ Worker ·/);
  const childWidget = agentWidgetLines(state.getAgents(), "a", false, 100).join("\n");
  assert.match(childWidget, /Root \(parent\)/);
  assert.doesNotMatch(childWidget, /\p{Script=Han}/u);
  const view = new AgentViewer(state, "root_test", false, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 30, () => {});
  for (const tab of ["1", "2", "3"]) { view.handleInput(tab); assert.doesNotMatch(view.render(120).join("\n"), /\p{Script=Han}/u); }
  view.dispose();
  // A closed-only relation no longer keeps the overview alive, but the parent still anchors Self.
  state.markClosed("a");
  assert.deepEqual(agentWidgetLines(state.getAgents(), "root_test", false, 80), []);
  assert.deepEqual(agentWidgetLines(state.getAgents(), "a", false, 80), ["Root (parent) · idle", "└─ Self"]);
});

test("all tool renderers tolerate partial args, old results, errors and expand snapshots", () => {
  for (const name of ["agent_create", "agent_send", "agent_read", "agent_list", "agent_status", "agent_interrupt", "agent_close", "agent_resume", "agent_profiles"]) {
    const renderer = agentToolRenderers(name);
    for (const width of [20, 80]) {
      assertWidth(renderer.renderCall({}, theme, { expanded: false }).render(width), width);
      const fallback = renderer.renderResult({ content: [{ type: "text", text: "旧版结果" }] }, { expanded: false, isPartial: false }, theme, { isError: false }).render(width);
      assert.match(fallback.join("\n"), /旧版结果/); assertWidth(fallback, width);
      const error = renderer.renderResult({ content: [{ type: "text", text: "失败原因" }], details: { agent: {} } }, { expanded: false, isPartial: false }, theme, { isError: true }).render(width);
      assert.match(error.join(""), /failed[\s\S]*失败原因/);
      const expanded = renderer.renderResult({ content: [], details: { legacy: "保留字段" } }, { expanded: true, isPartial: false }, theme, { isError: false }).render(width);
      assert.match(expanded.join(""), /保留字段/); assertWidth(expanded, width);
    }
  }
  const renderer = agentToolRenderers("agent_send");
  const long = renderer.renderCall({ text: "中文".repeat(200) }, theme, { expanded: false }).render(40);
  assert.ok(long.length < 14); assert.match(long.join("\n"), /lines hidden/);
  const receipt = renderer.renderResult({ content: [], details: { fromAgentId: "a", toAgentId: "r", delivery: "followUp", status: "delivered" } }, { expanded: false, isPartial: false }, theme, { isError: false }).render(100).join("\n");
  assert.match(receipt, /delivered/); assert.doesNotMatch(receipt, /read|success/);
  const profiles = agentToolRenderers("agent_profiles").renderResult({ content: [], details: { profiles: [{ name: "reviewer", description: "Review code", model: "openai-codex/gpt-5.6-luna", thinking: "high" }] } }, { expanded: false, isPartial: false }, theme, { isError: false }).render(100).join("\n");
  assert.match(profiles, /reviewer/); assert.match(profiles, /Review code/); assert.match(profiles, /openai-codex\/gpt-5.6-luna/); assert.match(profiles, /Thinking: high/);
});

test("incoming renderer displays authenticated envelope without duplicating or changing content", () => {
  let render!: Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
  registerAgentMessageRenderer({ registerMessageRenderer(_type: string, renderer: typeof render) { render = renderer; } } as ExtensionAPI);
  const message = { role: "custom" as const, customType: "pi-subagent-message", content: "[From Agent a]\n正文中文", display: true, details: { fromAgentId: "a", toAgentId: "r", fromAgentName: "检查", delivery: "steer" }, timestamp: 0 };
  const lines = render(message, { expanded: false, outputPad: 0 }, theme)!.render(100);
  assert.match(lines.join("\n"), /检查 → Self · steer[\s\S]*正文中文/);
  assert.equal(lines.join("\n").split("正文中文").length, 2);
  assert.equal(message.content, "[From Agent a]\n正文中文");
});

test("native incoming host keeps a padded card around collapsed and expanded messages", () => {
  let render!: Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
  registerAgentMessageRenderer({ registerMessageRenderer(_type: string, renderer: typeof render) { render = renderer; } } as ExtensionAPI);
  const message = { role: "custom" as const, customType: "pi-subagent-message", content: "[From Agent a]\n" + "回复正文\n".repeat(12), display: true, details: { fromAgentId: "a", toAgentId: "r", fromAgentName: "检查", delivery: "followUp" }, timestamp: 0 };
  const backgrounds: string[] = [];
  const cardTheme = { ...theme, bg: (role: string, text: string) => { backgrounds.push(role); return text; } } as Theme;
  const card = render(message, { expanded: false, outputPad: 1 }, cardTheme)!;
  const lines = card.render(80);
  assert.ok(backgrounds.length > 0); assert.ok(backgrounds.every((role) => role === "customMessageBg"));
  assert.equal(lines[0]!.trim(), ""); assert.equal(lines.at(-1)!.trim(), "");
  assert.match(lines[1]!, /^ 检查 → Self/); assert.match(lines[2]!, /^ 回复正文/);
  const host = new CustomMessageComponent(message, render);
  for (const width of [20, 40, 120]) {
    host.setExpanded(false); const collapsed = host.render(width); assertWidth(collapsed, width);
    assert.match(agentDisplayText(collapsed.join("\n")), /lines hidden/);
    host.setExpanded(true); const expanded = host.render(width); assertWidth(expanded, width);
    assert.match(agentDisplayText(expanded.join("\n")), /From: a/);
    assert.ok(expanded.length > collapsed.length);
  }
  assert.equal(message.content.split("回复正文").length, 13);
});

test("coordination message renderers register identically for root and child sessions", () => {
  const types: string[] = [];
  registerCoordinationMessageRenderers({ registerMessageRenderer(type: string) { types.push(type); } } as unknown as ExtensionAPI);
  assert.deepEqual([...types].sort(), ["pi-subagent-delivery-receipt", "pi-subagent-message", "pi-subagent-turn-error"]);
});

test("tool cards render with a self-only identity when no registry is available", () => {
  const renderer = agentToolRenderers("agent_send", () => ({ selfId: "agent_abcd12", agents: [{ agentId: "agent_abcd12", name: "检查" }] }));
  const lines = renderer.renderResult({ content: [], details: { fromAgentId: "agent_abcd12", toAgentId: "root_preview", text: "正文", delivery: "followUp", status: "accepted" } }, { expanded: false, isPartial: false }, theme, { isError: false, state: {} }).render(60);
  assert.match(lines.join("\n"), /Self → root_preview/);
  assert.match(lines.join("\n"), /accepted/);
  assertWidth(lines, 60);
});

test("delivery receipts share the incoming card frame and never carry the body", () => {
  let render!: Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
  registerDeliveryReceiptRenderer({ registerMessageRenderer(_type: string, renderer: typeof render) { render = renderer; } } as ExtensionAPI);
  const message = { role: "custom" as const, customType: "pi-subagent-delivery-receipt", content: "Delivery dropped: message m1 (root_preview → agent_abcd12) · PI_SUBAGENT_DROPPED: reader-exited (t)", display: true, details: { messageId: "m1", fromAgentId: "root_preview", senderName: "Root", peerAgentId: "agent_abcd12", peerName: "检查", outcome: "dropped", observedAt: "t", error: "PI_SUBAGENT_DROPPED: reader-exited" }, timestamp: 0 };
  const backgrounds: string[] = [];
  const cardTheme = { ...theme, bg: (role: string, text: string) => { backgrounds.push(role); return text; } } as Theme;
  const lines = render(message, { expanded: false, outputPad: 1 }, cardTheme)!.render(80);
  assert.ok(backgrounds.length > 0); assert.ok(backgrounds.every((role) => role === "customMessageBg"));
  assert.equal(lines[0]!.trim(), ""); assert.equal(lines.at(-1)!.trim(), "");
  assert.match(lines[1]!, /^ Self → 检查/); assert.match(lines[1]!, /dropped\s*$/);
  assert.match(lines[2]!, /^ PI_SUBAGENT_DROPPED: reader-exited/);
  assert.doesNotMatch(lines.join("\n"), /─/);
  const host = new CustomMessageComponent(message, render);
  for (const width of [20, 40, 120]) { host.setExpanded(false); assertWidth(host.render(width), width); }
});

test("turn-error cards come from System and keep the child name in the body", () => {
  let render!: Parameters<ExtensionAPI["registerMessageRenderer"]>[1];
  registerTurnErrorRenderer({ registerMessageRenderer(_type: string, renderer: typeof render) { render = renderer; } } as ExtensionAPI);
  const message = { role: "custom" as const, customType: "pi-subagent-turn-error", content: "Agent turn error: worker (a) · fetch failed (t)", display: true, details: { toAgentId: "r", childAgentId: "a", childName: "worker", error: "fetch failed", observedAt: "t" }, timestamp: 0 };
  const lines = render(message, { expanded: false, outputPad: 1 }, theme)!.render(80);
  assert.match(lines[1]!, /^ System → Self/); assert.match(lines[1]!, /failed\s*$/);
  assert.match(lines.join("\n"), /worker turn ended with an error/);
  assert.doesNotMatch(lines.join("\n"), /Self → Self/);
  assertWidth(lines, 80);
});

test("viewer navigates tree, narrow details, messages and missing history without mutations", () => {
  const { state, port, child } = fixture(); child("a"); child("b", "a");
  let closed = 0, redraws = 0;
  const keys = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.down": "j" });
  const view = new AgentViewer(state, "root_test", true, theme, keys, () => redraws++, () => 30, () => closed++);
  const before = port.readEntries().length;
  assert.match(view.render(120).join("\n"), /Historical/);
  view.handleInput("j"); view.handleInput("\r");
  assert.match(view.render(60).join("\n"), /Agents · 检查中文 a/);
  assertWidth(view.render(30), 30);
  view.handleInput("2"); assert.match(view.render(100).join("\n"), /No messages/);
  view.handleInput("3"); assert.match(view.render(100).join("\n"), /History file missing/);
  view.handleInput("\x1b"); assert.equal(closed, 0);
  view.handleInput("\x1b"); assert.equal(closed, 1);
  assert.equal(port.readEntries().length, before);
  const count = redraws; state.markStarted("a", { observedAt: "now" }); assert.equal(redraws, count);
});

test("viewer filters by state through the panel, keeps matches reachable and reports an empty result", () => {
  const { state, child } = fixture();
  child("a", "root_test", "Closed worker"); child("b", "a", "Closed grandchild");
  child("live", "root_test", "Live worker"); child("idle", "root_test", "Stopped worker");
  child("mid", "root_test", "Closed parent"); child("under", "mid", "Live descendant");
  state.markClosed("a"); state.markClosed("b"); state.markClosed("mid"); state.markStopped("idle", "normal");
  const roles: [string, string][] = [];
  const recording = { fg: (role: string, text: string) => { roles.push([role, text]); return text; }, bg: (_role: string, text: string) => text } as Theme;
  let closed = 0;
  const view = new AgentViewer(state, "root_test", false, recording, new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 30, () => closed++);
  const text = (width = 80) => { const lines = view.render(width); assertWidth(lines, width); return lines.join("\n"); };
  const roleOf = (label: string) => roles.filter(([, line]) => line.includes(label)).map(([role]) => role);
  // Default filter hides closed; a hidden state survives only as dim context for a visible descendant.
  const tree = text();
  assert.match(tree, /filter · hide closed/); assert.match(tree, /Live worker/); assert.match(tree, /Stopped worker/);
  assert.match(tree, /Closed parent/); assert.match(tree, /Live descendant/); assert.doesNotMatch(tree, /Closed worker|Closed grandchild/);
  assert.deepEqual(roleOf("Closed parent"), ["dim"]); assert.deepEqual(roleOf("Live descendant"), []);
  // f opens the panel; space cycles the closed row from hide to any, revealing every state again.
  view.handleInput("f");
  assert.match(text(120), /\[Filter\]/); assert.match(text(120), /Enter\/Space to change · Esc to cancel/);
  for (let index = 0; index < 4; index++) view.handleInput("\x1b[B"); // starting → closed
  view.handleInput(" ");
  assert.match(text(120), /filter · all/); assert.match(text(120), /Closed worker · closed/);
  // only closed: the selection moves to the first match and unrelated states disappear.
  view.handleInput(" ");
  const onlyClosed = text(120);
  assert.match(onlyClosed, /filter · only closed/); assert.match(onlyClosed, /›\s+└ Closed worker/);
  assert.doesNotMatch(onlyClosed, /Live worker|Stopped worker|Live descendant/);
  // x clears every row; Esc returns focus to the tree without closing the viewer.
  view.handleInput("x");
  assert.match(text(120), /filter · all/); assert.match(text(120), /Live worker/);
  view.handleInput("\x1b"); assert.doesNotMatch(text(), /\[Filter\]/);
  // Hiding every state leaves an explicit empty state instead of a blank tree.
  view.handleInput("f");
  for (let index = 0; index < 6; index++) { view.handleInput(" "); view.handleInput(" "); view.handleInput("\x1b[B"); }
  view.handleInput("\x1b");
  assert.match(text(), /No agents match the filter · f to change/);
  assert.doesNotMatch(text(), /Live worker|Closed worker/);
  // The panel restores the tree, and closing it never closed the viewer.
  view.handleInput("f"); view.handleInput("x"); view.handleInput("\x1b");
  assert.match(text(), /Live worker/); assert.match(text(), /Closed worker/);
  assert.equal(closed, 0);
  view.dispose();
});

test("viewer merges delivery updates without read state, selection or scroll", () => {
  const { state, child } = fixture(); child("a");
  const view = new AgentViewer(state, "root_test", false, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 20, () => {});
  view.handleInput("2");
  const before = view.render(100).join("\n");
  const msg = state.acceptMessage({ fromAgentId: "a", toAgentId: "root_test", text: "第一条" });
  state.markMessageDelivery(msg.messageId, "delivered");
  const text = view.render(100).join("\n");
  assert.match(text, /Messages: 1/); assert.match(text, /delivered/);
  assert.doesNotMatch(text, /new|read|unread/);
  assert.equal(text.split("第一条").length, 2);
  assert.match(before, /No messages/);
  view.handleInput("r"); assert.match(view.render(100).join("\n"), /Messages: 1/);
  view.dispose();
});

test("viewer loads paginated visible native history only on demand, filters reasoning, preserves page on refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-viewer-"));
  try {
    const { state } = fixture(), path = join(dir, "child.jsonl");
    state.createAgent({ agentId: "a", name: "history", parentAgentId: "root_test", cwd: dir, childSessionFile: path });
    const entries = Array.from({ length: 40 }, (_, index) => ({ type: "message", id: `m${index}`, message: { role: "assistant", content: [{ type: "thinking", thinking: "HIDDEN_REASONING" }, { type: "text", text: `答案${index}` }] } }));
    writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const view = new AgentViewer(state, "root_test", false, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 40, () => {});
    view.handleInput("\x1b[B"); view.handleInput("3");
    // Newest-first default: page 1 opens on the newest entry (答案39).
    const first = view.render(120).join("\n"); assert.match(first, /答案39/); assert.doesNotMatch(first, /答案0/); assert.doesNotMatch(first, /HIDDEN_REASONING/);
    view.handleInput("n"); assert.match(view.render(120).join("\n"), /答案9/);
    assert.match(view.render(120).join("\n"), /page 2/);
    view.handleInput("r"); assert.match(view.render(120).join("\n"), /page 2/);
    view.handleInput("\t"); view.handleInput("\x1b[A"); view.handleInput("\x1b[B"); view.handleInput("\t");
    assert.match(view.render(120).join("\n"), /page 2/);
    view.handleInput("p"); assert.match(view.render(120).join("\n"), /page 1/);
    view.dispose();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("controller is a no-op in RPC and print even when hasUI is true", async () => {
  let handler!: (args: string, ctx: ExtensionContext) => Promise<void>;
  const controller = new AgentTuiController({ registerCommand(_name: string, command: { handler: typeof handler }) { handler = command.handler; } } as ExtensionAPI);
  const { state } = fixture();
  for (const mode of ["rpc", "print"]) {
    const ctx = { mode, hasUI: true, ui: new Proxy({}, { get() { throw new Error("RPC UI must not be accessed"); } }) } as ExtensionContext;
    controller.attach(ctx, state, "root_test", false);
    await handler("", ctx); controller.dispose();
  }
});

test("controller coalesces idle-root background redraws and releases subscriptions on reattach", async () => {
  const { state, child } = fixture();
  let factory!: (tui: unknown, theme: Theme) => { render(width: number): string[] };
  let cleared = 0, renders = 0;
  const ctx = { mode: "tui", ui: { setWidget(_key: string, component: typeof factory | undefined) { if (component) factory = component; else cleared++; } } } as unknown as ExtensionContext;
  const controller = new AgentTuiController({ registerCommand() {} } as unknown as ExtensionAPI);
  controller.attach(ctx, state, "root_test", false);
  const widget = factory({ requestRender() { renders++; } }, theme);
  assert.deepEqual(widget.render(100), []);
  child("a"); state.markStarted("a", { observedAt: "now" }); state.markActivity("a", "tool");
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(renders, 1); assert.match(widget.render(100).join("\n"), /· tool/);
  controller.attach(ctx, state, "root_test", true);
  factory({ requestRender() { renders++; } }, theme);
  state.markActivity("a", "idle"); controller.dispose();
  await new Promise((resolve) => setTimeout(resolve, 65));
  assert.equal(renders, 1); assert.equal(cleared, 2);
});

test("viewer retains detail scroll across background updates and tree navigation", () => {
  const { state, child } = fixture(); child("a"); state.markStarted("a", { observedAt: "now" });
  state.acceptMessage({ fromAgentId: "a", toAgentId: "root_test", text: Array.from({ length: 40 }, (_, n) => `行号 ${n}`).join("\n") });
  const view = new AgentViewer(state, "root_test", false, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {}, () => 18, () => {});
  view.handleInput("2"); view.render(100); view.handleInput("\x1b[6~");
  const before = view.render(100).join("\n"); assert.match(before, /行号 5/);
  state.markActivity("a", "tool");
  const after = view.render(100).join("\n");
  assert.equal(after.replace("· tool", "· idle"), before);
  view.handleInput("\t"); view.handleInput("\x1b[B"); view.handleInput("\x1b[A"); view.handleInput("\t");
  assert.equal(view.render(100).join("\n"), after);
  view.dispose();
});
