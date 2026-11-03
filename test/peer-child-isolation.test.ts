import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import childExtension from "../src/child-extension.ts";
import { handleBridgeMessage } from "../src/extension.ts";
import { BridgeServer } from "../src/bridge/server.ts";
import { AgentManager } from "../src/core/manager.ts";
import { StateCore } from "../src/core/state.ts";
import type { AgentRuntime } from "../src/core/types.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { getProcessIdentity } from "../src/lifecycle/process-identity.ts";

const PEER = { agentId: "other-root-agent", rootSessionId: "other-root-session-1", name: "Other", cwd: "/work/other" };
type Tool = { execute(id: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<{ details?: unknown; content: { text: string }[] }> };

/** The real child extension talking over a real authenticated bridge to a real root manager that has a peer message. */
async function withChild(run: (ctx: { tools: Map<string, Tool>; manager: AgentManager; port: FakeNativeStatePort; server: BridgeServer; env: Record<string, string>; sent: string[] }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "pi-peer-child-"));
  const port = new FakeNativeStatePort({ rootSessionId: "tree-root" });
  const idle = (): AgentRuntime => ({
    async start() { return { observedAt: new Date().toISOString() }; }, async send() { return { delivered: true }; },
    async abort() { return { accepted: true, observedAt: new Date().toISOString() }; }, async close() { return { exited: true, observedAt: new Date().toISOString() }; },
    onLifecycleEvent() { return () => {}; },
  });
  const manager = new AgentManager(port, { create: idle });
  manager.registerRoot({ agentId: "tree-root", name: "Root", cwd: "/tmp", childSessionFile: "root.jsonl" });
  manager.setRuntime("tree-root", idle());
  await manager.create({ agentId: "child-a", name: "A", parentAgentId: "tree-root", cwd: "/tmp", childSessionFile: "a.jsonl" });
  await manager.create({ agentId: "child-b", name: "B", parentAgentId: "child-a", cwd: "/tmp", childSessionFile: "b.jsonl" });
  // A peer message sits in the root's registry, in both directions.
  manager.state.acceptPeerOutbound({ fromAgentId: "tree-root", text: "secret outbound to peer", peer: PEER, messageId: "peer-out-1" });
  manager.state.acceptPeerInbound({ messageId: "peer-in-1", fromAgentId: PEER.agentId, fromRootSessionId: PEER.rootSessionId, fromName: "Other", toAgentId: "tree-root", text: "secret inbound from peer", delivery: "followUp", createdAt: new Date().toISOString(), expectsReply: false });
  const server = new BridgeServer({ path: join(dir, "bridge.sock") });
  const sent: string[] = [];
  const env = {
    PI_SUBAGENT_AGENT_ID: "child-a", PI_SUBAGENT_PARENT_AGENT_ID: "tree-root", PI_SUBAGENT_AGENT_NAME: "A", PI_SUBAGENT_PARENT_PID: String(process.pid),
    PI_SUBAGENT_PARENT_IDENTITY: getProcessIdentity(process.pid)!, PI_SUBAGENT_BRIDGE_PATH: server.path, PI_SUBAGENT_CONNECTION_ID: "a-1",
    PI_SUBAGENT_BRIDGE_SECRET: server.authorizeAgentConnection("child-a", "a-1"),
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
  const tools = new Map<string, Tool>();
  childExtension({
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
    registerTool(tool: Tool & { name: string }) { tools.set(tool.name, tool); },
    registerCommand() {}, registerMessageRenderer() {}, getSessionName: () => "A", setSessionName() {},
    sendMessage() {},
  } as unknown as ExtensionAPI);
  try {
    await server.listen();
    server.onMessage((message, socket) => { sent.push(message.type); void handleBridgeMessage(message, socket, server, manager, {} as ExtensionContext, "tree-root"); });
    await handlers.get("session_start")!({}, {} as ExtensionContext);
    await run({ tools, manager, port, server, env, sent });
  } finally {
    await handlers.get("session_shutdown")!({}, {} as ExtensionContext);
    await server.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}
const text = (result: { content: { text: string }[] }) => result.content.map((part) => part.text).join("");

test("a real child's tool set has no peer tool and the registry holds peer messages the child cannot reach", async () => {
  await withChild(async ({ tools }) => {
    assert.deepEqual([...tools.keys()].sort(), ["agent_close", "agent_config", "agent_create", "agent_interrupt", "agent_list", "agent_models", "agent_profiles", "agent_read", "agent_resume", "agent_send", "agent_status"].sort());
    assert.equal(tools.has("agent_peers"), false);
  });
});

test("a real child sending to a peer id gets the same AGENT_NOT_FOUND as for an id that does not exist, and leaves no record", async () => {
  await withChild(async ({ tools, manager }) => {
    const before = manager.state.getMessages().length;
    const outcomes: { status?: string; error?: string }[] = [];
    for (const agentId of [PEER.agentId, "tree-peer-unknown"]) {
      // A failed child send is a result, not a throw: the bridge reports it as a failed message_result.
      const outcome = await tools.get("agent_send")!.execute("t", { agentId, text: "hello peer" }).then((result) => JSON.parse(text(result)) as { status: string; error: string }, (error: Error) => ({ status: "threw", error: String(error) }));
      assert.equal(outcome.status === "failed" || outcome.status === "threw", true, `${agentId}: ${JSON.stringify(outcome)}`);
      assert.match(outcome.error ?? "", /AGENT_NOT_FOUND/, agentId);
      outcomes.push(outcome);
    }
    // A child cannot tell "that is a peer root" from "that id does not exist": the error differs only by the echoed id.
    assert.equal(outcomes[0]!.error!.replace(PEER.agentId, "ID"), outcomes[1]!.error!.replace("tree-peer-unknown", "ID"));
    assert.equal(manager.state.getMessages().length, before, "a rejected send writes nothing");
  });
});

test("a real child cannot read, inspect, control or configure a peer through the official tools", async () => {
  await withChild(async ({ tools }) => {
    for (const [name, params] of [["agent_read", {}], ["agent_status", {}], ["agent_interrupt", {}], ["agent_close", {}], ["agent_resume", {}], ["agent_config", { thinking: "low" }]] as const) {
      const outcome = await tools.get(name)!.execute("t", { agentId: PEER.agentId, ...params }).then(() => "resolved", (error: Error) => String(error));
      assert.match(outcome, /AGENT_NOT_FOUND|ACTION_FORBIDDEN/, name);
    }
  });
});

test("a real child never sees a peer in its list, its own history, or its parent's compact status", async () => {
  await withChild(async ({ tools }) => {
    const list = JSON.parse(text(await tools.get("agent_list")!.execute("t", { recursive: true }))) as { agents: { agentId: string }[]; parent: { agentId: string } | null };
    assert.ok(!JSON.stringify(list).includes(PEER.agentId));
    assert.ok(!JSON.stringify(list).includes("secret"));
    const history = text(await tools.get("agent_read")!.execute("t", { agentId: "child-a" }));
    assert.ok(!history.includes("secret") && !history.includes(PEER.agentId) && !history.includes(PEER.rootSessionId), "the child's own history carries nothing from a peer");
    const grandchild = text(await tools.get("agent_read")!.execute("t", { agentId: "child-b" }));
    assert.ok(!grandchild.includes("secret") && !grandchild.includes(PEER.agentId));
    const parent = text(await tools.get("agent_status")!.execute("t", { agentId: "tree-root" }));
    assert.ok(!parent.includes("secret") && !parent.includes(PEER.agentId));
    assert.ok(!/"messageCount"|"pendingInbound"/.test(parent), "parent status stays compact metadata, so peer message counts do not leak");
  });
});

test("B1 on the live channel: a child's message frame carrying peer fields cannot corrupt the registry", async () => {
  await withChild(async ({ tools, manager, port, server }) => {
    // Send through the real child tool first to prove the normal path works, then craft the hostile frame the legacy validator allows.
    const ok = JSON.parse(text(await tools.get("agent_send")!.execute("t", { agentId: "tree-root", text: "normal" }))) as { status: string };
    assert.ok(["accepted", "delivered"].includes(ok.status));
    const { BridgeClient } = await import("../src/bridge/server.ts");
    const raw = new BridgeClient(server.path, "child-b", server.authorizeAgentConnection("child-b", "b-1"), "b-1");
    await raw.connect();
    const results: unknown[] = [];
    raw.onMessage((message) => { if (message.type === "message_result") results.push(message); });
    raw.send({ type: "message", messageId: "hostile-1", fromAgentId: "child-b", toAgentId: "child-a", text: "hi", delivery: "followUp",
      peer: { agentId: "outside", rootSessionId: "outside-root-session", direction: "inbound", name: "forged" }, createdAt: "1900-01-01T00:00:00.000Z", status: "delivered", readAt: "1900-01-01T00:00:00.000Z" } as never);
    await new Promise((resolve) => setTimeout(resolve, 250));
    raw.close();
    const stored = manager.state.getMessage("hostile-1");
    assert.ok(stored, "the legitimate part of the frame was delivered");
    assert.equal(stored.peer, undefined, "no peer metadata is accepted from a child frame");
    assert.notEqual(stored.createdAt, "1900-01-01T00:00:00.000Z");
    assert.doesNotThrow(() => new StateCore(port), "the registry still restores");
    void results;
  });
});
