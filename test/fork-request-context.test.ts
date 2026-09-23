import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createForkedChildSession } from "../src/native/fork-session.ts";

// Run against the dependency by default; a file URL can select the installed Pi
// SDK to exercise newer native system-message/checkpoint formats without models.
const sdkEntry = process.env.PI_FORK_TEST_SDK_ENTRY ?? import.meta.resolve("@earendil-works/pi-coding-agent");
const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, convertToLlm } = await import(sdkEntry);
const { AssistantMessageEventStream } = await import(new URL("../node_modules/@earendil-works/pi-ai/dist/index.js", sdkEntry).href);

for (const compacted of [false, true]) test(`native fork ${compacted ? "checkpoint" : "history"} survives the first custom-message model request`, async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-fork-request-"));
  const sourceFile = join(dir, "source.jsonl");
  const timestamp = "2026-01-01T00:00:00.000Z";
  const system = { role: "system", content: "", sections: { preamble: "Historical system prefix", addendum: "Your Agent ID: historical\nParent Agent ID: old-parent" }, toolsAdded: [], timestamp: 1 };
  const user = { role: "user", content: "Historical user request", timestamp: 2 };
  const source = [
    { type: "session", version: 3, id: "historical", timestamp, cwd: dir },
    { type: "message", id: "system", parentId: null, timestamp, message: system },
    { type: "message", id: "user", parentId: "system", timestamp, message: user },
    ...(compacted ? [{ type: "compaction", id: "compact", parentId: "user", timestamp, firstKeptEntryId: "user", summary: "Historical summary", tokensBefore: 100, systemMessage: system, retainedTail: [system, user] }] : []),
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  writeFileSync(sourceFile, source);
  let session: { sendCustomMessage(message: { customType: string; content: string; display: boolean }, options: { triggerTurn: boolean }): Promise<void>; dispose(): void } | undefined;
  try {
    const fork = await createForkedChildSession({ forkId: "historical", sourceFile, cwd: dir, sessionDir: dir, parentSession: join(dir, "parent.jsonl"), parentAgentId: "new-parent" });
    const forkBefore = readFileSync(fork.sessionFile, "utf8");
    const manager = SessionManager.open(fork.sessionFile);
    const inherited = SessionManager.open(sourceFile).buildSessionContext().messages;
    const requests: Array<{ messages: unknown[] }> = [];
    const model = { id: "fixture", name: "Fixture", provider: "fixture", api: "openai-completions", baseUrl: "http://unused.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1024 };
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, systemPromptOverride: () => "Different startup prompt", agentsFilesOverride: () => ({ agentsFiles: [] }) });
    await loader.reload();
    const modelRuntime = {
      streamSimple: (_model: unknown, context: { messages: unknown[] }) => {
        requests.push(structuredClone(context));
        const stream = new AssistantMessageEventStream();
        const message = { role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() };
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
        return stream;
      },
    };
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, model, thinkingLevel: "off", tools: [], sessionManager: manager, settingsManager, resourceLoader: loader, modelRuntime }));
    await session!.sendCustomMessage({ customType: "pi-subagent-message", content: "NEW_TASK", display: false }, { triggerTurn: true });
    assert.equal(requests.length, 1);
    const expected = convertToLlm(inherited);
    assert.deepEqual(requests[0]!.messages.slice(0, expected.length), expected);
    const encoded = JSON.stringify(requests[0]!.messages);
    assert.ok(encoded.indexOf(`Your Agent ID: ${fork.sessionId}`) > encoded.indexOf("Historical user request"));
    assert.ok(encoded.indexOf("NEW_TASK") > encoded.indexOf(`Your Agent ID: ${fork.sessionId}`));
    assert.equal(readFileSync(sourceFile, "utf8"), source);
    assert.ok(readFileSync(fork.sessionFile, "utf8").startsWith(forkBefore), "native first request must append, never rewrite historical bytes");
  } finally {
    session?.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
