import assert from "node:assert/strict";
import { test } from "node:test";
import { childRpcArgs, childSystemPromptAdditions, childSystemPromptFile } from "../src/rpc/agent-runtime.ts";

const agent = {
  agentId: "a", parentAgentId: "r", childSessionFile: "/tmp/a.jsonl",
  model: { provider: "openai-codex", id: "gpt-5.6-luna" }, thinkingLevel: "high",
};

test("child adds the frozen profile prompt before the identity block", () => {
  assert.deepEqual(
    childSystemPromptAdditions({ ...agent, profile: { name: "reviewer", prompt: "Review without editing." } }),
    ["Review without editing.", "Your Agent ID: a\nParent Agent ID: r\nAgent Profile: reviewer"],
  );
});

test("child without a profile keeps the minimal two-line identity", () => {
  assert.deepEqual(childSystemPromptAdditions({ agentId: "a", parentAgentId: null }), ["Your Agent ID: a\nParent Agent ID: null"]);
});

test("child args append the system prompt file and keep model and thinking", () => {
  const systemPromptFile = childSystemPromptFile(agent.childSessionFile);
  assert.equal(systemPromptFile, "/tmp/a.jsonl.system.md");
  const args = childRpcArgs(agent, { childExtensionPath: "/repo/src/child-extension.ts", skillPath: "/repo/skills/agent-coordination/SKILL.md", systemPromptFile });
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], systemPromptFile);
  assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 2), ["--model", "openai-codex/gpt-5.6-luna"]);
  assert.deepEqual(args.slice(args.indexOf("--thinking"), args.indexOf("--thinking") + 2), ["--thinking", "high"]);
  assert.equal(childRpcArgs(agent, { childExtensionPath: "x", skillPath: "y" }).includes("--append-system-prompt"), false);
});
