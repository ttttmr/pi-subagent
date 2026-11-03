import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import childExtension from "../src/child-extension.ts";

const AGENT_TOOLS = ["agent_send", "agent_create", "agent_profiles", "agent_models", "agent_config", "agent_read", "agent_list", "agent_status", "agent_interrupt", "agent_close", "agent_resume"];

test("child registers the shared message renderers and the same tool cards as root", () => {
  const env = {
    PI_SUBAGENT_AGENT_ID: "a", PI_SUBAGENT_PARENT_AGENT_ID: "r", PI_SUBAGENT_AGENT_NAME: "Worker",
    PI_SUBAGENT_PARENT_PID: String(process.pid), PI_SUBAGENT_PARENT_IDENTITY: "identity",
    PI_SUBAGENT_BRIDGE_PATH: "/tmp/pi-subagent-absent.sock", PI_SUBAGENT_CONNECTION_ID: "a-1", PI_SUBAGENT_BRIDGE_SECRET: "secret",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const messageTypes: string[] = [];
  const tools = new Map<string, Record<string, unknown>>();
  try {
    childExtension({
      on() {}, registerCommand() {}, getSessionName() { return "Worker"; }, setSessionName() {},
      registerMessageRenderer(type: string) { messageTypes.push(type); },
      registerTool(tool: Record<string, unknown>) { tools.set(String(tool.name), tool); },
    } as unknown as ExtensionAPI);
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.deepEqual([...messageTypes].sort(), ["pi-subagent-delivery-receipt", "pi-subagent-message", "pi-subagent-message-batch", "pi-subagent-peer-resumed", "pi-subagent-runtime-fault", "pi-subagent-turn-error", "pi-subagent-watchdog"]);
  assert.deepEqual([...tools.keys()].sort(), [...AGENT_TOOLS].sort());
  for (const name of AGENT_TOOLS) {
    assert.equal(typeof tools.get(name)?.renderCall, "function", name);
    assert.equal(typeof tools.get(name)?.renderResult, "function", name);
  }
});
