import assert from "node:assert/strict";
import { test } from "node:test";
import { childRpcArgs, childSystemPromptAdditions, childSystemPromptFile } from "../src/rpc/agent-runtime.ts";

const agent = {
  agentId: "a", parentAgentId: "r", childSessionFile: "/tmp/a.jsonl",
  model: { provider: "openai-codex", id: "gpt-5.6-luna" }, thinkingLevel: "high",
};

test("child puts fixed runtime guidance before the profile prompt", () => {
  assert.deepEqual(
    childSystemPromptAdditions({ ...agent, profile: { name: "reviewer", prompt: "Review without editing." } }),
    [
      "Your Agent ID: a\nParent Agent ID: r",
      "Before proceeding, read the bundled `agent-coordination` Skill and follow its guidance.",
      "Agent Profile: reviewer",
      "Review without editing.",
    ],
  );
});

test("child without a profile still receives fixed runtime guidance", () => {
  assert.deepEqual(childSystemPromptAdditions({ agentId: "a", parentAgentId: null }), [
    "Your Agent ID: a\nParent Agent ID: null",
    "Before proceeding, read the bundled `agent-coordination` Skill and follow its guidance.",
  ]);
});

test("fork identity stays in its transition message while profile configuration is retained", () => {
  const additions = childSystemPromptAdditions({
    ...agent,
    fork: { agentId: "historical", sessionFile: "/tmp/historical.jsonl", entryId: "leaf" },
    profile: { name: "reviewer", prompt: "Review without editing." },
  });
  assert.deepEqual(additions, [
    "Before proceeding, read the bundled `agent-coordination` Skill and follow its guidance.",
    "Agent Profile: reviewer",
    "Review without editing.",
  ]);
  assert.doesNotMatch(additions.join("\n"), /Your Agent ID|Parent Agent ID|Root Session ID/);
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
