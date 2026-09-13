import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../../src/extension.ts";

/** Test-only observation of the real registered tool before any assistant turn. */
export default function nativeGateProbe(pi: ExtensionAPI): void {
  let createTool: { execute(id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<unknown> } | undefined;
  rootExtension(new Proxy(pi, {
    get(target, property) {
      if (property !== "registerTool") return Reflect.get(target, property);
      return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => {
        if (tool.name === "agent_create") createTool = tool as unknown as typeof createTool;
        target.registerTool(tool);
      };
    },
  }));
  pi.registerCommand("native_gate_probe", {
    description: "Test-only native persistence precondition probe; no model call",
    handler: async (_args, ctx) => {
      const before = ctx.sessionManager.getEntries();
      let error = "";
      try {
        if (!createTool) throw new Error("TEST_TOOL_NOT_REGISTERED");
        await createTool.execute("gate-probe", { cwd: ctx.cwd, task: "MUST_NOT_START", model: "openai-codex/gpt-5.6-luna", thinking: "high", tools: [] }, undefined, undefined, ctx);
      } catch (caught) { error = String(caught); }
      await writeFile(join(ctx.cwd, "native-gate-result.json"), JSON.stringify({ error, before, after: ctx.sessionManager.getEntries() }));
    },
  });
}
