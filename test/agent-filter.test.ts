import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRecord, AgentState } from "../src/core/types.ts";
import { agentFilterLabel, agentFilterMatches, agentFilterMode, agentFilterSelection, agentFilterSet, agentTreeRows } from "../src/ui/agent-filter.ts";

let created = 0;
function agent(agentId: string, parentAgentId: string | null, state: AgentState, name = agentId): AgentRecord {
  const createdAt = `2026-01-01T00:00:${String(created++).padStart(2, "0")}.000Z`;
  return { agentId, name, parentAgentId, rootSessionId: "root", childSessionFile: `${agentId}.jsonl`, cwd: "/project", state, activity: "idle", createdAt, updatedAt: createdAt };
}
/** root → stopped → open grandchild, and root → closed subtree. */
function tree() {
  return [agent("root", null, "open"), agent("stopped", "root", "stopped"), agent("grandchild", "stopped", "open"), agent("closed", "root", "closed")];
}
const ids = (rows: { agent: AgentRecord }[]) => rows.map((row) => row.agent.agentId);

test("filter modes are tri-state per state and an inactive entry stays out of the model", () => {
  const hidden = agentFilterSet({}, "closed", "hide");
  assert.deepEqual(hidden, { closed: "hide" });
  assert.equal(agentFilterMode(hidden, "closed"), "hide");
  assert.equal(agentFilterMode(hidden, "open"), "any");
  assert.deepEqual(agentFilterSet(hidden, "closed", "only"), { closed: "only" });
  assert.deepEqual(agentFilterSet({ closed: "hide", open: "only" }, "closed", "any"), { open: "only" });
  assert.deepEqual(agentFilterSet({}, "open", "any"), {});
});

test("include and exclude modes match the agent_list contract and keep enum order in labels", () => {
  assert.equal(agentFilterMatches({ state: "open" }, {}), true);
  assert.equal(agentFilterMatches({ state: "closed" }, { closed: "hide" }), false);
  assert.equal(agentFilterMatches({ state: "open" }, { closed: "hide" }), true);
  assert.equal(agentFilterMatches({ state: "open" }, { open: "only" }), true);
  assert.equal(agentFilterMatches({ state: "closed" }, { open: "only" }), false);
  assert.equal(agentFilterMatches({ state: "stopped" }, { open: "only", stopped: "hide" }), false);
  assert.equal(agentFilterLabel({}), "");
  assert.equal(agentFilterLabel({ closed: "hide" }), "hide closed");
  assert.equal(agentFilterLabel({ stopped: "hide", open: "only", starting: "only" }), "only starting, open · hide stopped");
});

test("tree rows prune filtered states, keep matching ancestors as context and never orphan a match", () => {
  const agents = tree();
  assert.deepEqual(ids(agentTreeRows(agents, {}, new Set(), undefined)), ["root", "stopped", "grandchild", "closed"]);
  // A closed subtree disappears with its descendants, while a stopped ancestor survives for its open child.
  const hidden = agentTreeRows(agents, { closed: "hide" }, new Set(), undefined);
  assert.deepEqual(ids(hidden), ["root", "stopped", "grandchild"]);
  assert.deepEqual(hidden.map((row) => row.structural), [false, false, false]);
  const onlyOpen = agentTreeRows(agents, { open: "only" }, new Set(), undefined);
  assert.deepEqual(ids(onlyOpen), ["root", "stopped", "grandchild"]);
  assert.deepEqual(onlyOpen.map((row) => [row.agent.agentId, row.structural]), [["root", false], ["stopped", true], ["grandchild", false]]);
  // Collapse hides descendants, not a matching node, so expanding always restores them.
  const collapsed = agentTreeRows(agents, { open: "only" }, new Set(["stopped"]), undefined);
  assert.deepEqual(ids(collapsed), ["root", "stopped"]);
  assert.deepEqual(collapsed.map((row) => [row.agent.agentId, row.structural]), [["root", false], ["stopped", true]]);
  assert.deepEqual(ids(agentTreeRows(agents, { open: "only" }, new Set(["root"]), undefined)), ["root"]);
});

test("tree rows keep the selection through state changes but report an empty filter instead of a phantom row", () => {
  const agents = tree();
  const closedSelection = agents.map((item) => item.agentId === "closed" ? { ...item, state: "closed" as const } : item);
  // The selected node became closed after the filter was set: it stays visible as context.
  const pinned = agentTreeRows(closedSelection, { closed: "hide" }, new Set(), "closed");
  assert.deepEqual(ids(pinned), ["root", "stopped", "grandchild", "closed"]);
  assert.equal(pinned.at(-1)?.structural, true);
  // Nothing matches: the tree reports the filter instead of keeping the selection alive.
  assert.deepEqual(agentTreeRows(agents, { unknown: "only" }, new Set(), "root"), []);
});

test("filter changes re-target the selection to itself, its nearest matching ancestor or the first match", () => {
  const agents = tree();
  assert.equal(agentFilterSelection(agents, { closed: "hide" }, "grandchild"), "grandchild");
  assert.equal(agentFilterSelection(agents, { open: "only" }, "grandchild"), "grandchild");
  assert.equal(agentFilterSelection(agents, { closed: "only" }, "grandchild"), "closed");
  assert.equal(agentFilterSelection(agents, { stopped: "only" }, "closed"), "stopped");
  assert.equal(agentFilterSelection(agents, { unknown: "only" }, "root"), undefined);
});
