import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentProfileRoots, createAgentProfileCatalog, discoverAgentProfiles, parseAgentMarkdown } from "../src/core/profiles.ts";
import { AGENT_PROFILE_PROMPT_MAX } from "../src/core/types.ts";
import { AgentManager } from "../src/core/manager.ts";
import { FakeNativeStatePort } from "../src/native/fake-state.ts";
import { agentIdentityText } from "../src/tool-contract.ts";
import { isBridgeMessage } from "../src/bridge/protocol.ts";

type RootKind = "pi-project" | "agents-project" | "pi-user" | "agents-user";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-profiles-"));
  const project = join(dir, "project"), home = join(dir, "home");
  const agentDir = join(home, ".pi", "agent");
  const locations: Record<RootKind, string> = {
    "pi-project": join(project, ".pi", "agents"),
    "agents-project": join(project, ".agents", "agents"),
    "pi-user": join(agentDir, "agents"),
    "agents-user": join(home, ".agents", "agents"),
  };
  const write = (kind: RootKind, name: string, body: string) => {
    const path = join(locations[kind], name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  };
  return { dir, project, agentDir, home, write, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("standard agent markdown keeps name/description/model/thinking and body as the prompt", () => {
  const { frontmatter, body } = parseAgentMarkdown(`---\nname: reviewer\ndescription: "Read-only review"\nmodel: openai-codex/gpt-5.6-luna\nthinking: high\ntools: read, grep\npermissionMode: plan\n---\n\nYou are a reviewer.\n`);
  assert.equal(frontmatter.name, "reviewer");
  assert.equal(frontmatter.description, "Read-only review");
  assert.equal(frontmatter.model, "openai-codex/gpt-5.6-luna");
  assert.equal(frontmatter.thinking, "high");
  assert.equal(body, "You are a reviewer.");
});

test("discovery uses Pi's .pi/.agents roots and prefers project over user", () => {
  const { project, agentDir, home, write, cleanup } = fixture();
  try {
    write("pi-project", "reviewer.md", `---\nname: reviewer\nmodel: openai-codex/project-pi\nthinking: high\n---\nProject Pi`);
    write("agents-project", "reviewer.md", `---\nname: reviewer\nmodel: openai-codex/project-agents\n---\nProject Agents`);
    write("agents-project", join("nested", "scout.md"), `---\nname: scout\n---\nNested scout`);
    write("pi-user", "reporter.md", `---\nname: reporter\nthinking: low\n---\nUser Pi`);
    write("agents-user", "reporter.md", `---\nname: reporter\n---\nUser Agents`);
    write("pi-project", "broken.md", `no frontmatter here`);
    const profiles = discoverAgentProfiles(agentProfileRoots(project, agentDir, home));
    assert.deepEqual(profiles.map((profile) => profile.name).sort(), ["reporter", "reviewer", "scout"]);
    const reviewer = profiles.find((profile) => profile.name === "reviewer");
    assert.equal(reviewer?.model, "openai-codex/project-pi");
    assert.equal(reviewer?.thinking, "high");
    assert.equal(profiles.find((profile) => profile.name === "scout")?.prompt, "Nested scout");
    assert.equal(profiles.find((profile) => profile.name === "reporter")?.thinking, "low");
  } finally { cleanup(); }
});

test("invalid thinking values are ignored", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-thinking-"));
  try {
    writeFileSync(join(dir, "odd.md"), `---\nname: odd\nthinking: turbo\n---\nbody`);
    const [profile] = discoverAgentProfiles([dir]);
    assert.equal(profile?.name, "odd");
    assert.equal(profile?.thinking, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("project .agents roots are discovered from ancestor directories up to the git root", () => {
  const { project, agentDir, home, cleanup } = fixture();
  try {
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, ".agents", "agents"), { recursive: true });
    writeFileSync(join(project, ".agents", "agents", "root-level.md"), `---\nname: root-level\n---\nRoot`);
    const nested = join(project, "packages", "app");
    mkdirSync(join(nested, ".agents", "agents"), { recursive: true });
    writeFileSync(join(nested, ".agents", "agents", "nearest.md"), `---\nname: nearest\n---\nNearest`);
    const profiles = discoverAgentProfiles(agentProfileRoots(nested, agentDir, home));
    assert.deepEqual(profiles.map((profile) => profile.name), ["nearest", "root-level"]);
  } finally { cleanup(); }
});

test("catalog exposes metadata only, without prompt or discovery bookkeeping", () => {
  const { project, agentDir, home, write, cleanup } = fixture();
  try {
    write("pi-project", "reviewer.md", `---\nname: reviewer\ndescription: Review code\nmodel: openai-codex/gpt-5.6-luna\nthinking: high\n---\nReview without editing.`);
    const catalog = createAgentProfileCatalog(project, agentDir, home);
    assert.deepEqual(catalog.list(), [{ name: "reviewer", description: "Review code", model: "openai-codex/gpt-5.6-luna", thinking: "high" }]);
    assert.equal(catalog.resolve("reviewer")?.prompt, "Review without editing.");
    assert.equal(catalog.resolve("missing"), undefined);
  } finally { cleanup(); }
});

test("catalog reflects profile files written after it was created", () => {
  const { project, agentDir, home, write, cleanup } = fixture();
  try {
    const catalog = createAgentProfileCatalog(project, agentDir, home);
    assert.equal(catalog.resolve("late"), undefined);
    write("pi-project", "late.md", `---\nname: late\n---\nLate profile`);
    assert.equal(catalog.resolve("late")?.prompt, "Late profile");
    assert.deepEqual(catalog.list().map((profile) => profile.name), ["late"]);
  } finally { cleanup(); }
});

test("identity adds the profile line only when a profile is set", () => {
  assert.equal(agentIdentityText("a", "r"), "Your Agent ID: a\nParent Agent ID: r");
  assert.equal(agentIdentityText("a", "r", "reviewer"), "Your Agent ID: a\nParent Agent ID: r\nAgent Profile: reviewer");
  assert.equal(agentIdentityText("r", null), "Your Agent ID: r\nParent Agent ID: null");
});

test("bridge requires an Agent name, accepts an optional profile, and lists profiles read-only", () => {
  assert.equal(isBridgeMessage({ type: "child_create", requestId: "c", parentAgentId: "r", config: { name: "Review", cwd: "/tmp", profile: "reviewer" } }), true);
  // cwd is optional now: it inherits the creating agent's own directory.
  assert.equal(isBridgeMessage({ type: "child_create", requestId: "c", parentAgentId: "r", config: { name: "Review" } }), true);
  assert.equal(isBridgeMessage({ type: "child_create", requestId: "c", parentAgentId: "r", config: { cwd: "/tmp", profile: "reviewer" } }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "profiles" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "profiles", name: "reviewer" }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "status", agentId: "a", detail: true }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "status", agentId: "a", detail: "yes" }), false);
  // name/detail are scoped to their actions, like model/thinkingLevel on config.
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "read", agentId: "a", name: "x" }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "list", detail: true }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "list", states: ["closed", "stopped"] }), true);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "list", states: [] }), false);
  assert.equal(isBridgeMessage({ type: "child_action", requestId: "q", action: "list", states: ["bogus"] }), false);
  assert.equal(isBridgeMessage({ type: "child_create", requestId: "c", parentAgentId: "r", config: { name: "A", cwd: "/tmp", instructions: "x" } }), false);
});

function setup() {
  const port = new FakeNativeStatePort({ rootSessionId: "profile-root" });
  const manager = new AgentManager(port, { create() { throw new Error("state-only fixture must not spawn"); } });
  manager.registerRoot({ name: "Root", agentId: "r", childSessionFile: "root.jsonl", cwd: "/tmp" });
  return { manager, port };
}

test("a profile snapshot is frozen on the record and survives restore without re-reading files", () => {
  const { manager, port } = setup();
  const created = manager.state.createAgent({ name: "Review", agentId: "a", parentAgentId: "r", cwd: "/tmp", childSessionFile: "a.jsonl", profile: { name: "reviewer", prompt: "Review without editing." } });
  assert.deepEqual(created.profile, { name: "reviewer", prompt: "Review without editing." });
  assert.equal(manager.state.agentSummary(created).profile, "reviewer");
  assert.equal("profile" in manager.state.agentSummary(manager.state.getAgent("r")!), false);
  const restored = new AgentManager(port, { create() { throw new Error("restore must not spawn"); } });
  assert.deepEqual(restored.state.getAgent("a")?.profile, { name: "reviewer", prompt: "Review without editing." });
});

test("invalid profile snapshots fail closed before writing native state", () => {
  const { manager, port } = setup();
  assert.throws(() => manager.state.createAgent({ name: "A", agentId: "x", parentAgentId: "r", cwd: "/tmp", childSessionFile: "x.jsonl", profile: { name: "" } }), /AGENT_INPUT_INVALID/);
  assert.throws(() => manager.state.createAgent({ name: "A", agentId: "y", parentAgentId: "r", cwd: "/tmp", childSessionFile: "y.jsonl", profile: { name: "big", prompt: "x".repeat(AGENT_PROFILE_PROMPT_MAX + 1) } }), /AGENT_INPUT_INVALID/);
  assert.equal(port.entries.filter((entry) => (entry.data as { recordType?: string }).recordType === "agent").length, 1);
});
