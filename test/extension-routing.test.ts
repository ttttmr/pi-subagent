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
  const catalog: AgentProfileCatalog = { list: () => [{ name: "reviewer", model: "openai-codex/gpt-5.6-luna", thinking: "high" }], resolve: () => undefined };
  const { request } = await setup(catalog);
  const response = await request({ type: "child_action", requestId: "profiles", action: "profiles" });
  assert.equal(response.ok, true);
  assert.deepEqual((response.data as { profiles: unknown[] }).profiles, [{ name: "reviewer", model: "openai-codex/gpt-5.6-luna", thinking: "high" }]);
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
  assert.equal((await request({ type: "child_action", requestId: "interrupt-child", action: "interrupt", agentId: "c" })).ok, true);
  assert.equal(manager.state.getAgent("c")?.state, "open");
  assert.equal((await request({ type: "child_action", requestId: "close-child", action: "close", agentId: "c" })).ok, true);
  assert.equal(manager.state.getAgent("c")?.state, "closed");
});
