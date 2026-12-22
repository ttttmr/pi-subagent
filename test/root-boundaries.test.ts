import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../src/extension.ts";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";

for (const appendFails of [false, true]) {
  test(`root initialization and self-lifecycle boundaries (appendFails=${appendFails})`, async () => {
    const dir = await mkdtemp("/tmp/pi-subagent-root-boundaries-");
    const path = join(dir, "root.jsonl");
    const rootSessionId = randomUUID();
    const rootId = `root_${rootSessionId}`;
    const port = new FakeNativeStatePort({ rootSessionId });
    const state = new StateCore(port);
    state.registerRoot({ name: "Root", agentId: rootId, cwd: dir, childSessionFile: path });
    state.createAgent({ name: "Restored worker", agentId: "worker", parentAgentId: rootId, cwd: dir, childSessionFile: join(dir, "worker.jsonl") });
    const statuses: Array<string | undefined> = [];
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<unknown> }>();
    const ctx = { mode: "rpc", ui: { setStatus(key: string, text: string | undefined) { assert.equal(key, "pi-subagent"); statuses.push(text); } }, cwd: dir, thinkingLevel: "high", sessionManager: {
      getSessionId: () => rootSessionId,
      getSessionFile: () => path,
      getEntries: () => port.readEntries(),
      getHeader: () => null,
    } } as unknown as ExtensionContext;
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<unknown> }) { tools.set(tool.name, tool); },
      appendEntry() { if (appendFails) throw new Error("TEST_NATIVE_APPEND_FAILED"); },
    } as unknown as ExtensionAPI);
    try {
      // Synthetic port fixture, not a production native-session persistence oracle.
      await writeFile(path, "");
      if (appendFails) {
        await assert.rejects(handlers.get("session_start")!({ reason: "startup" }, ctx), /TEST_NATIVE_APPEND_FAILED/);
        assert.equal(existsSync(`${path}.pi-subagent-owner`), false);
      } else {
        await handlers.get("session_start")!({ reason: "startup" }, ctx);
        assert.equal(statuses.at(-1), "Agents: 1 stopped", "root entry must attach RPC status to the restored tree");
        const beforeStart = handlers.get("before_agent_start")!;
        const identity = `Your Agent ID: ${rootId}\nParent Agent ID: null`;
        const sections = { t3_code_orchestration: "existing guidance" };
        const prompt = { systemPromptOptions: { sections }, get systemPrompt() { throw new Error("Unexpected full prompt render"); } };
        assert.equal(await beforeStart(prompt, ctx), undefined);
        assert.deepEqual(sections, { t3_code_orchestration: "existing guidance", pi_subagent_identity: identity });
        for (const forced of ["earlier extension", ""]) {
          const options = { sections: {}, forceSystemPrompt: forced };
          assert.deepEqual(await beforeStart({ systemPromptOptions: options, systemPrompt: forced }, ctx),
            { systemPrompt: `${forced}\n\n${identity}` });
          assert.deepEqual(options.sections, {});
        }
        for (const [event, activity, currentTool] of [
          [{ type: "agent_start" }, "generating", undefined],
          [{ type: "tool_execution_start", toolName: "bash", args: { command: "echo ready" } }, "tool", "bash: echo ready"],
          [{ type: "tool_execution_end" }, "generating", undefined],
          [{ type: "agent_settled" }, "idle", undefined],
        ] as const) {
          await handlers.get(event.type)!(event, ctx);
          const result = await tools.get("agent_status")!.execute("root-activity", { agentId: rootId }) as { details: { agent: { activity: string; currentTool?: string } } };
          assert.equal(result.details.agent.activity, activity, event.type);
          assert.equal(result.details.agent.currentTool, currentTool, event.type);
        }
        for (const action of ["interrupt", "close", "resume"]) {
          await assert.rejects(tools.get(`agent_${action}`)!.execute("self", { agentId: rootId }), /ACTION_FORBIDDEN/);
        }
      }
    } finally {
      await handlers.get("session_shutdown")!({}, ctx);
      if (!appendFails) assert.equal(statuses.at(-1), undefined, "shutdown must clear the RPC status");
      await rm(dir, { recursive: true, force: true });
    }
  });
}
