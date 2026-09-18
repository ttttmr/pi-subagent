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
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<unknown> }>();
    const ctx = { cwd: dir, thinkingLevel: "high", sessionManager: {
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
        for (const action of ["interrupt", "close", "resume"]) {
          await assert.rejects(tools.get(`agent_${action}`)!.execute("self", { agentId: rootId }), /ACTION_FORBIDDEN/);
        }
      }
    } finally {
      await handlers.get("session_shutdown")!({}, ctx);
      await rm(dir, { recursive: true, force: true });
    }
  });
}
