import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { AgentCreateParameters, AgentConfigParameters, normalizeAgentArgs, prepareAgentArgs } from "../src/tool-contract.ts";

for (const [name, parameters, base] of [
  ["agent_create", AgentCreateParameters, { name: "Child" }],
  ["agent_config", AgentConfigParameters, { agentId: "child-id", model: "fixture/model" }],
] as const) {
  test(`${name} thinking has a schema-valid omission when all fields are required`, () => {
    // Model-facing compatibility fixture: require every property without adding null.
    // This is not a claim about any historical provider request.
    const forced = { ...parameters, required: Object.keys(parameters.properties) };
    const args = Object.fromEntries(Object.keys(parameters.properties).map((key) => [key,
      key === "expectsReply" ? false : key === "replyWithinMs" ? 60_000 : "",
    ]));
    Object.assign(args, base);
    assert.equal(Value.Check(forced, args), true);
    const prepared = prepareAgentArgs(name)(args);
    const validated = validateToolArguments({ name, description: "test", parameters }, { type: "toolCall", id: "test", name, arguments: prepared as { [key: string]: string | number | boolean } });
    assert.equal(Object.hasOwn(validated, "thinking"), false);
    assert.equal(Object.hasOwn(normalizeAgentArgs(name, args), "thinking"), false);
  });

  test(`${name} preserves explicit thinking and rejects unsupported levels`, () => {
    for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      const args = { ...base, thinking };
      assert.equal(Value.Check(parameters, args), true);
      assert.deepEqual(normalizeAgentArgs(name, args), args);
    }
    for (const thinking of ["turbo", "inherit", false, 42]) {
      assert.equal(Value.Check(parameters, { ...base, thinking }), false);
    }
    for (const thinking of [undefined, null, "", " \t\n"]) {
      assert.deepEqual(normalizeAgentArgs(name, { ...base, thinking }), base);
    }
  });
}
