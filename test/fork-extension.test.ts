import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../src/extension.ts";
import { StateCore } from "../src/core/state.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { getRecordedRootSessionId } from "../src/native/state-store.ts";

for (const reason of ["fork", "startup"]) {
  test(`fork history remains queryable without ownership on ${reason}`, async () => {
    const port = new FakeNativeStatePort({ rootSessionId: "original" });
    const state = new StateCore(port);
    state.registerRoot({ name: "Root", agentId: "root_original", cwd: "/tmp", childSessionFile: "root.jsonl" });
    state.createAgent({ name: "a", agentId: "a", parentAgentId: "root_original", cwd: "/tmp", childSessionFile: "a.jsonl" });
    const entries = port.readEntries();
    const handlers = new Map<string, (event: { reason: string }, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }>();
    let appends = 0;
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: { reason: string }, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }) { tools.set(tool.name, tool); },
      appendEntry() { appends++; },
    } as unknown as ExtensionAPI);
    const ctx = { sessionManager: {
      getSessionId: () => "fork-copy",
      getEntries: () => entries,
      getSessionFile: () => { throw new Error("historical session must not acquire file ownership"); },
    } } as unknown as ExtensionContext;
    await handlers.get("session_start")!({ reason }, ctx);
    const listed = await tools.get("agent_list")!.execute("list", {});
    assert.deepEqual((listed.details as { agents: { agentId: string }[] }).agents.map((a) => a.agentId), ["a"]);
    const status = await tools.get("agent_status")!.execute("status", { agentId: "a" });
    assert.equal((status.details as { agent: { childSessionFile: string } }).agent.childSessionFile, "a.jsonl");
    for (const name of ["agent_create", "agent_send", "agent_config", "agent_interrupt", "agent_close", "agent_resume"]) {
      await assert.rejects(tools.get(name)!.execute("mutation", {}), /FORK_READ_ONLY/);
    }
    await handlers.get("session_shutdown")!({ reason: "shutdown" }, ctx);
    assert.equal(appends, 0);
  });
}

test("read-only fork lists compatible profiles for delegation, without owning a tree", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-subagent-fork-profiles-"));
  try {
    mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
    writeFileSync(join(dir, ".pi", "agents", "reviewer.md"), "---\nname: reviewer\nmodel: openai-codex/gpt-5.6-luna\n---\nReview without editing.\n");
    const port = new FakeNativeStatePort({ rootSessionId: "original" });
    new StateCore(port).registerRoot({ name: "Root", agentId: "root_original", cwd: dir, childSessionFile: "root.jsonl" });
    const handlers = new Map<string, (event: { reason: string }, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, { execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }>();
    rootExtension({
      registerCommand() {},
      registerMessageRenderer() {},
      on(name: string, handler: (event: { reason: string }, ctx: ExtensionContext) => Promise<void>) { handlers.set(name, handler); },
      registerTool(tool: { name: string; execute(id: string, params: Record<string, unknown>): Promise<{ details: unknown }> }) { tools.set(tool.name, tool); },
      appendEntry() { throw new Error("a fork must not write"); },
    } as unknown as ExtensionAPI);
    const ctx = { cwd: dir, sessionManager: {
      getSessionId: () => "fork-copy",
      getEntries: () => port.readEntries(),
      getSessionFile: () => { throw new Error("historical session must not acquire file ownership"); },
    } } as unknown as ExtensionContext;
    await handlers.get("session_start")!({ reason: "fork" }, ctx);
    const listed = await tools.get("agent_profiles")!.execute("profiles", {});
    assert.deepEqual((listed.details as { profiles: { name: string }[] }).profiles.map((profile) => profile.name), ["reviewer"]);
    await handlers.get("session_shutdown")!({ reason: "shutdown" }, ctx);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mixed recorded authorities fail closed", () => {
  const make = (root: string) => ({ type: "custom", customType: "pi-subagent.state.v1", data: { version: 1, kind: "pi-subagent-state", rootSessionId: root, sequence: 1, recordType: "diagnostic", data: {} } });
  assert.throws(() => getRecordedRootSessionId([make("a"), make("b")]), /AUTHORITY_AMBIGUOUS/);
});
