import assert from "node:assert/strict";
import { test } from "node:test";
import type { Socket } from "node:net";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { handleBridgeMessage } from "../src/extension.ts";
import type { BridgeServer } from "../src/bridge/server.ts";
import type { BridgeMessage } from "../src/bridge/protocol.ts";
import { AgentManager } from "../src/core/manager.ts";
import type { AgentProfileCatalog } from "../src/core/profiles.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";

async function setup(catalog?: AgentProfileCatalog) {
  const manager = new AgentManager(new FakeNativeStatePort({ rootSessionId: "root" }), { create: () => ({
    async start() { return { observedAt: new Date().toISOString() }; },
    async configure(agent, input) { return { observedAt: new Date().toISOString(), model: input.model ?? agent.model, thinkingLevel: input.thinkingLevel ?? agent.thinkingLevel }; },
    async send() { return { delivered: true }; },
    async abort() { return { accepted: true, observedAt: new Date().toISOString() }; },
    async close() { return { exited: true, observedAt: new Date().toISOString() }; },
    onLifecycleEvent() { return () => {}; },
  }) });
  manager.registerRoot({ name: "Root", agentId: "r", cwd: "/tmp", childSessionFile: "r.jsonl" });
  for (const [agentId, parentAgentId] of [["a", "r"], ["c", "a"], ["s", "r"]]) {
    await manager.create({ name: agentId!, agentId: agentId!, parentAgentId: parentAgentId!, cwd: "/tmp", childSessionFile: `${agentId}.jsonl` });
  }
  const responses: BridgeMessage[] = [];
  const bridge = { getAgentId: () => "a", send: (_socket: Socket, message: BridgeMessage) => responses.push(message) } as unknown as BridgeServer;
  const request = async (message: BridgeMessage) => {
    await handleBridgeMessage(message, {} as Socket, bridge, manager, {} as ExtensionContext, "r", catalog);
    const response = responses.pop();
    assert.equal(response?.type, "child_result");
    if (response?.type !== "child_result") throw new Error("missing response");
    return response;
  };
  return { manager, request };
}

test("child profile listing is read-only and uses the root catalog", async () => {
  const catalog: AgentProfileCatalog = {
    list: () => [{ name: "reviewer", model: "openai-codex/gpt-5.6-luna", thinking: "high" }],
    resolve: (name) => name === "reviewer" ? { name: "reviewer", model: "openai-codex/gpt-5.6-luna", thinking: "high", prompt: "Review without editing.", path: "/profiles/reviewer.md" } : undefined,
  };
  const { request } = await setup(catalog);
  const response = await request({ type: "child_action", requestId: "profiles", action: "profiles" });
  assert.equal(response.ok, true);
  assert.deepEqual((response.data as { profiles: unknown[] }).profiles, [{ name: "reviewer", model: "openai-codex/gpt-5.6-luna", thinking: "high" }]);
  const detail = await request({ type: "child_action", requestId: "profile-detail", action: "profiles", name: "reviewer" });
  assert.equal(detail.ok, true);
  assert.equal((detail.data as { profile: { prompt?: string } }).profile.prompt, "Review without editing.");
  const missing = await request({ type: "child_action", requestId: "profile-missing", action: "profiles", name: "missing" });
  assert.equal(missing.ok, false);
  assert.match(missing.error!, /PROFILE_NOT_FOUND/);
});

test("child status omits the frozen prompt unless detail is set", async () => {
  const { manager, request } = await setup();
  manager.state.createAgent({ name: "p", agentId: "p", parentAgentId: "a", cwd: "/tmp", childSessionFile: "p.jsonl", profile: { name: "reviewer", prompt: "Review without editing." } });
  const compact = await request({ type: "child_action", requestId: "status-compact", action: "status", agentId: "p" });
  assert.equal(compact.ok, true);
  // Compact views carry the profile as a plain name string, like agentSummary.
  assert.equal((compact.data as { agent: { profile?: unknown } }).agent.profile, "reviewer");
  const detail = await request({ type: "child_action", requestId: "status-detail", action: "status", agentId: "p", detail: true });
  assert.equal(detail.ok, true);
  assert.equal((detail.data as { agent: { profile?: { prompt?: string } } }).agent.profile?.prompt, "Review without editing.");
  // The record itself is untouched; only the view is bounded.
  assert.equal(manager.state.getAgent("p")?.profile?.prompt, "Review without editing.");
  // Other actions bound their returned records the same way.
  manager.state.markStarted("p", { observedAt: new Date().toISOString() });
  manager.state.markStopped("p", "normal");
  const configured = await request({ type: "child_action", requestId: "config-p", action: "config", agentId: "p", thinkingLevel: "low" });
  assert.equal(configured.ok, true);
  // Action receipts carry a compact view, not the record: profile is a name only.
  assert.equal((configured.data as { agent: { profile?: string } }).agent.profile, "reviewer");
  assert.equal((configured.data as { agent: { thinkingLevel?: string } }).agent.thinkingLevel, "low");
  assert.equal("observation" in (configured.data as Record<string, unknown>), false);
  assert.equal("childSessionFile" in (configured.data as { agent: object }).agent, false);
  // Recent failure evidence rides the receipt, so no status call is needed to learn why it ended.
  manager.state.markTurnError("p", "fetch failed");
  const closed = await request({ type: "child_action", requestId: "close-p", action: "close", agentId: "p" });
  assert.equal(closed.ok, true);
  assert.equal((closed.data as { agents: { lastTurnError?: { error: string } }[] }).agents[0]?.lastTurnError?.error, "fetch failed");
});

test("child lifecycle controls cannot target self, parent or sibling", async () => {
  const { manager, request } = await setup();
  for (const agentId of ["a", "r", "s"]) for (const action of ["interrupt", "resume", "close"] as const) {
    const response = await request({ type: "child_action", requestId: `${action}-${agentId}`, action, agentId });
    assert.equal(response.ok, false);
    assert.match(response.error!, /ACTION_FORBIDDEN/);
    assert.equal(manager.state.getAgent(agentId)?.state, "open");
  }
});

test("child config routes only to strict descendants", async () => {
  const { manager, request } = await setup();
  const response = await request({ type: "child_action", requestId: "config", action: "config", agentId: "c", model: { provider: "fixture", id: "configured" }, thinkingLevel: "medium" });
  assert.equal(response.ok, true);
  assert.equal((manager.state.getAgent("c")?.model)?.id, "configured");
  for (const target of ["a", "r", "s"]) {
    const denied = await request({ type: "child_action", requestId: `config-${target}`, action: "config", agentId: target, thinkingLevel: "low" });
    assert.equal(denied.ok, false);
    assert.match(denied.error!, /ACTION_FORBIDDEN/);
  }
});

test("child routes enforce descendants and correlate request receipts", async () => {
  const { manager, request } = await setup();
  for (const action of ["read", "status", "close"] as const) {
    const response = await request({ type: "child_action", requestId: action, action, agentId: "s" });
    assert.equal(response.requestId, action);
    assert.equal(response.ok, false);
    assert.match(response.error!, /ACTION_FORBIDDEN/);
  }
  assert.equal((await request({ type: "child_action", requestId: "parent-status", action: "status", agentId: "r" })).ok, true);
  assert.equal((await request({ type: "child_action", requestId: "parent-read", action: "read", agentId: "r" })).ok, false);
  assert.equal((await request({ type: "child_action", requestId: "own-status", action: "status", agentId: "a" })).ok, true);
  const interrupted = await request({ type: "child_action", requestId: "interrupt-child", action: "interrupt", agentId: "c" });
  assert.equal(interrupted.ok, true);
  // Action receipts are compact views: lifecycle and config, no record plumbing.
  assert.equal((interrupted.data as { agent: { agentId: string } }).agent.agentId, "c");
  assert.equal("childSessionFile" in (interrupted.data as { agent: object }).agent, false);
  assert.equal(manager.state.getAgent("c")?.state, "open");
  assert.equal((await request({ type: "child_action", requestId: "close-child", action: "close", agentId: "c" })).ok, true);
  assert.equal(manager.state.getAgent("c")?.state, "closed");
  const resumed = await request({ type: "child_action", requestId: "resume-child", action: "resume", agentId: "c" });
  assert.equal(resumed.ok, true);
  assert.equal((resumed.data as { agent: { agentId: string; state: string } }).agent.agentId, "c");
  assert.equal("childSessionFile" in (resumed.data as { agent: object }).agent, false);
});
