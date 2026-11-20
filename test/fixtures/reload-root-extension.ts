import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import rootExtension from "../../src/extension.ts";

type Tool = { execute(id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext): Promise<{ details?: unknown; content: Array<{ text?: string }> }> };

/**
 * Test-only root: drives the real registered agent tools from commands, so reload can be exercised
 * end to end without a model call. Results go to `fx-result.json` in the session cwd.
 */
export default function reloadRootFixture(pi: ExtensionAPI): void {
  const tools = new Map<string, Tool>();
  rootExtension(new Proxy(pi, {
    get(target, property) {
      if (property !== "registerTool") return Reflect.get(target, property);
      return (tool: Parameters<ExtensionAPI["registerTool"]>[0]) => { tools.set(tool.name, tool as unknown as Tool); target.registerTool(tool); };
    },
  }));
  pi.on("session_start", (event, ctx) => appendFileSync(join(ctx.cwd, "root-starts.log"), `${process.pid} ${event.reason} ${Date.now()}\n`));
  pi.registerCommand("fx_tool", {
    description: "Test-only: run one agent tool with JSON arguments",
    handler: async (args, ctx) => {
      const space = args.indexOf(" ");
      const name = space < 0 ? args : args.slice(0, space);
      const params = space < 0 ? {} : JSON.parse(args.slice(space + 1));
      let result: unknown;
      try {
        const tool = tools.get(name);
        if (!tool) throw new Error(`TEST_TOOL_MISSING: ${name}`);
        const output = await tool.execute("fx", params, undefined, undefined, ctx);
        result = { ok: true, data: JSON.parse(output.content[0]?.text ?? "null") };
      } catch (error) { result = { ok: false, error: String(error) }; }
      writeFileSync(join(ctx.cwd, "fx-result.json"), JSON.stringify(result));
    },
  });
}
